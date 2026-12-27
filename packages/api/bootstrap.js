/*
 * Mio bootstrap bridge.
 *
 * This file is intentionally dependency-free and runs as a classic script.
 * The runtime injects window.__MIO_BOOT__ before it; dev mode reads the same
 * values from the page query string. It is the only implementation of the
 * WebSocket/JSON-RPC transport.
 *
 * The token is not part of a document that an unauthenticated request can read:
 * the shell loads /__mio__/open first, which sets the __mio_token cookie and
 * redirects to the page. A shell old enough to inject the token into
 * __MIO_BOOT__ directly still works, because that value is used first.
 */
(function () {
  "use strict";

  if (window.Mio && window.Mio.__mio) return;

  function readCookie(name) {
    var parts = (document.cookie || "").split(";");
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i].trim();
      var equals = part.indexOf("=");
      if (equals <= 0 || part.slice(0, equals) !== name) continue;
      var value = part.slice(equals + 1);
      try {
        return decodeURIComponent(value);
      } catch (error) {
        return value;
      }
    }
    return null;
  }

  /** Boot token first (dev query, older shells), then the handshake cookie. */
  function resolveToken(source) {
    if (source && source.token) return source.token;
    var cookie = readCookie("__mio_token");
    return cookie && cookie.length > 0 ? cookie : null;
  }

  function readBoot() {
    if (window.__MIO_BOOT__) return window.__MIO_BOOT__;
    try {
      var params = new URLSearchParams(window.location.search);
      var port = params.get("__mio_port");
      var token = params.get("__mio_token");
      if (!port) return null;
      return {
        port: Number(port),
        token: token || undefined,
        platform: params.get("__mio_platform") || "web",
        apiVersion: "1.0.0",
        theme: params.get("__mio_theme") || undefined,
        app: {
          id: params.get("__mio_app_id") || "dev.mio.app",
          name: params.get("__mio_app_name") || "Mio App",
          version: params.get("__mio_app_version") || "0.0.0"
        }
      };
    } catch (error) {
      return null;
    }
  }

  var boot = readBoot();
  if (!boot || !boot.port) {
    console.error("[Mio] bootstrap data is missing; the bridge was not started");
    return;
  }

  var token = resolveToken(boot);
  if (!token) {
    console.error(
      "[Mio] the bridge token is missing; load the app through the shell so the handshake can set it",
    );
    return;
  }

  // Set before the bridge itself, so @iyexin/mio-api and app code can tell
  // whether they are inside the shell: outside Mio this file returns above and
  // the flag stays undefined.
  window.__MIO__ = {
    platform: boot.platform || "web",
    apiVersion: boot.apiVersion || "1.0.0",
    theme: boot.theme && boot.theme !== "system" ? boot.theme : undefined,
    app: boot.app || {}
  };

  function MioError(code, message, data) {
    var error = new Error(message);
    error.name = "MioError";
    error.code = code;
    error.data = data;
    return error;
  }

  var nextId = 1;
  var pending = new Map();
  var listeners = new Map();
  var outgoing = [];
  var socket = null;
  var reconnectTimer = null;
  var reconnectDelay = 250;
  var closedByApp = false;
  var opened = false;
  var state = "connecting";
  var heartbeat = null;
  var HEARTBEAT_INTERVAL = 5000;
  var HEARTBEAT_TIMEOUT = 4000;

  function setState(next) {
    if (state === next) return;
    state = next;
    dispatch("bridge.state", { state: next });
  }

  var resolveReady;
  var rejectReady;
  var ready = new Promise(function (resolve, reject) {
    resolveReady = resolve;
    rejectReady = reject;
  });
  var readyTimer = setTimeout(function () {
    if (!opened) {
      rejectReady(MioError("MIO_TIMEOUT", "Mio bridge did not connect in time"));
    }
  }, 15000);

  function endpoint() {
    return (
      "ws://127.0.0.1:" +
      boot.port +
      "/__mio__/rpc?token=" +
      encodeURIComponent(token)
    );
  }

  function connect() {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    socket = new WebSocket(endpoint());

    socket.onopen = function () {
      opened = true;
      reconnectDelay = 250;
      clearTimeout(readyTimer);
      setState("open");
      startHeartbeat();
      resolveReady({
        apiVersion: boot.apiVersion || "1.0.0",
        platform: boot.platform || "web",
        app: boot.app || {}
      });
      window.dispatchEvent(new CustomEvent("mio:ready", { detail: boot.app || {} }));
      var queue = outgoing;
      outgoing = [];
      for (var i = 0; i < queue.length; i++) {
        socket.send(queue[i]);
      }
    };

    socket.onmessage = function (event) {
      var message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        console.error("[Mio] invalid bridge message", error);
        return;
      }
      if (message.method && handleDataNotification(message.method, message.params || {})) {
        return;
      }
      if (message.method === "event" && message.params) {
        dispatch(message.params.name, message.params.data);
        return;
      }
      if (message.id === undefined || message.id === null) return;
      var request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        // `mioCode` is the stable symbolic code (FS_FORBIDDEN, ...); the JSON-RPC
        // `code` is an integer and stays available as `rpcCode`.
        var symbol = message.error.mioCode != null ? message.error.mioCode : message.error.code;
        var failure = MioError(
          symbol,
          message.error.message || "Mio call failed",
          message.error.data
        );
        if (typeof message.error.code === "number") {
          failure.rpcCode = message.error.code;
        }
        request.reject(failure);
      } else {
        request.resolve(message.result);
      }
    };

    socket.onerror = function () {
      // onclose will schedule reconnect
    };

    socket.onclose = function () {
      socket = null;
      stopHeartbeat();
      if (closedByApp) return;
      setState("closed");
      resetDataPlane("bridge disconnected");
      for (var entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(MioError("MIO_DISCONNECTED", "Mio bridge disconnected"));
      }
      pending.clear();
      if (reconnectTimer) return;
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        reconnectDelay = Math.min(reconnectDelay * 2, 10000);
        setState("connecting");
        connect();
      }, reconnectDelay);
    };
  }

  /*
   * A half-open socket looks alive forever: the OS only notices after minutes.
   * A ping every few seconds turns "the shell froze or died" into a fast
   * disconnect instead of a 30 second timeout on the next real call.
   */
  function startHeartbeat() {
    stopHeartbeat();
    heartbeat = setInterval(function () {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      request("ping", {}, HEARTBEAT_TIMEOUT).catch(function () {
        if (!socket) return;
        try {
          socket.close();
        } catch (error) {
          // onclose handles the reconnect.
        }
      });
    }, HEARTBEAT_INTERVAL);
  }

  function stopHeartbeat() {
    if (!heartbeat) return;
    clearInterval(heartbeat);
    heartbeat = null;
  }

  function request(method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (typeof method !== "string" || method.length === 0) {
        reject(MioError("MIO_BAD_REQUEST", "method must be a non-empty string"));
        return;
      }
      var id = nextId++;
      var payload = JSON.stringify({
        jsonrpc: "2.0",
        id: id,
        method: method,
        params: params || {}
      });
      // timeoutMs: 0 disables the deadline: interactive calls (a file picker,
      // a permission dialog) end when the user answers, not when a timer fires.
      var deadline = timeoutMs === undefined ? 0 : timeoutMs;
      var timer = 0;
      if (deadline > 0) {
        timer = setTimeout(function () {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(MioError("MIO_TIMEOUT", "Mio call timed out: " + method));
        }, deadline);
      }
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });

      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(payload);
      } else {
        outgoing.push(payload);
        connect();
      }
    });
  }

  function invoke(method, params, timeoutMs) {
    // No deadline by default: a file picker, a share sheet or a long process.exec
    // ends when the work ends, not when a timer fires. Liveness is the heartbeat's
    // job - a hung shell misses one ping and the socket closes, which rejects
    // every pending call with MIO_DISCONNECTED. Pass a timeoutMs to bound a call.
    return request(method, params, timeoutMs);
  }

  // Transport-level notifications (credit, reset, done) are JSON-RPC messages
  // without an id. They stay on the control socket so a paused data socket can
  // never hold back the acknowledgement that would unpause it.
  function notifyControl(method, params) {
    var payload = JSON.stringify({
      jsonrpc: "2.0",
      method: method,
      params: params || {}
    });
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(payload);
    else outgoing.push(payload);
  }

  function blobUrl(path, location) {
    var url =
      "http://127.0.0.1:" +
      boot.port +
      "/__mio__/blob?token=" +
      encodeURIComponent(token) +
      "&path=" +
      encodeURIComponent(path);
    if (location && location !== "sandbox") {
      url += "&location=" + encodeURIComponent(location);
    }
    return url;
  }

  function errorFromResponse(response, detail) {
    return MioError("FS_ERROR", detail || "HTTP " + response.status, {
      status: response.status
    });
  }

  async function readBlob(path, location) {
    var response;
    try {
      response = await fetch(blobUrl(path, location));
    } catch (error) {
      throw MioError("MIO_DISCONNECTED", "Blob request failed: " + path);
    }
    if (!response.ok) {
      var body = "";
      try {
        body = await response.text();
      } catch (error) {
        body = "";
      }
      throw errorFromResponse(response, body || undefined);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async function writeBlob(path, data, location) {
    var isBytes =
      data instanceof ArrayBuffer ||
      (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(data));
    if (!isBytes) {
      throw MioError(
        "MIO_BAD_REQUEST",
        "writeBlob expects an ArrayBuffer or typed array"
      );
    }
    var response;
    try {
      response = await fetch(blobUrl(path, location), {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: data
      });
    } catch (error) {
      throw MioError("MIO_DISCONNECTED", "Blob request failed: " + path);
    }
    if (!response.ok) {
      var body = "";
      try {
        body = await response.text();
      } catch (error) {
        body = "";
      }
      throw errorFromResponse(response, body || undefined);
    }
  }

  // ------------------------------------------------------------ data plane
  //
  // The control socket above stays JSON-RPC. Large or streaming payloads use
  // separate multiplexed binary WebSockets. A logical channel is an ordered
  // byte stream with a credit window in each direction:
  //
  //   data socket   DATA (binary payload) and END (ordered EOF)
  //   control WS    ready, credit, reset, done, channel ids from domain RPCs
  //
  // Credit is returned only after the consumer finishes with a chunk. The
  // credit / reset / done messages stay on the control socket because a data
  // socket paused by backpressure must never hold those messages behind it.

  var DATA_VERSION = 1;
  var DATA_HEADER = 16;
  var DATA_MAX_FRAME = 64 * 1024;
  var DATA_DEFAULT_WINDOW = 256 * 1024;
  var dataLanes = new Map();
  var dataChannels = new Map();
  var dataEncoder = new TextEncoder();

  function dataError(code, message) {
    var error = MioError(code, message);
    error.rpcCode = -32000;
    return error;
  }

  function encodeDataFrame(type, id, payload) {
    var length = payload ? payload.byteLength : 0;
    var buffer = new ArrayBuffer(DATA_HEADER + length);
    var view = new DataView(buffer);
    var bytes = new Uint8Array(buffer);
    bytes[0] = 0x4d;
    bytes[1] = 0x49;
    bytes[2] = 0x4f;
    bytes[3] = 0x31;
    view.setUint8(4, DATA_VERSION);
    view.setUint8(5, type);
    view.setUint16(6, 0, true);
    view.setUint32(8, id, true);
    view.setUint32(12, length, true);
    if (length) bytes.set(payload, DATA_HEADER);
    return buffer;
  }

  function readDataFrame(buffer) {
    var bytes = new Uint8Array(buffer);
    if (bytes.length < DATA_HEADER) throw new Error("data frame is shorter than its header");
    if (bytes[0] !== 0x4d || bytes[1] !== 0x49 || bytes[2] !== 0x4f || bytes[3] !== 0x31) {
      throw new Error("bad data frame magic");
    }
    var view = new DataView(buffer);
    if (view.getUint8(4) !== DATA_VERSION) throw new Error("unsupported data frame version");
    var type = view.getUint8(5);
    var id = view.getUint32(8, true);
    var length = view.getUint32(12, true);
    if (id === 0) throw new Error("invalid data channel id");
    if (length !== bytes.length - DATA_HEADER) throw new Error("data frame length mismatch");
    if (length > DATA_MAX_FRAME) throw new Error("data frame is too large");
    if (type !== 1 && type !== 2) throw new Error("unknown data frame type");
    if (type === 2 && length !== 0) throw new Error("END frame carries a payload");
    return { type: type, id: id, payload: bytes.subarray(DATA_HEADER) };
  }

  function DataChannel(id, lane, direction, options) {
    var self = this;
    this.id = id;
    this.lane = lane;
    this.kind = options.kind || "";
    this.inbound = direction === "read" || direction === "rw";
    this.outbound = direction === "write" || direction === "rw";
    this.ready = false;
    this.closed = false;
    this.remoteFinished = false;
    this.localFinished = !this.outbound;
    this.windowBytes =
      options.windowBytes === undefined ? DATA_DEFAULT_WINDOW : options.windowBytes;
    this.recvAllowance = this.inbound ? this.windowBytes : 0;
    this.sendCredit = 0;
    this.consumedPending = 0;
    this.creditThreshold = Math.max(1024, Math.floor(this.windowBytes / 4));
    this.creditTimer = null;
    this.queue = [];
    this.pumping = false;
    this.sendWaiters = [];
    this.ops = Promise.resolve();
    this.onData = options.onData || null;
    this.onFinish = options.onFinish || null;
    this.onReset = options.onReset || null;
    this.donePromise = new Promise(function (resolve, reject) {
      self.resolveDone = resolve;
      self.rejectDone = reject;
    });
    // Reset can reject donePromise before anyone awaits it.
    this.donePromise.catch(function () {});
  }

  DataChannel.prototype._enqueue = function (action) {
    var result = this.ops.then(action);
    this.ops = result.catch(function () {});
    return result;
  };

  DataChannel.prototype._wakeSenders = function () {
    var waiting = this.sendWaiters;
    this.sendWaiters = [];
    for (var i = 0; i < waiting.length; i += 1) waiting[i]();
  };

  DataChannel.prototype._laneOpen = function () {
    var lane = dataLanes.get(this.lane);
    return !!lane && !!lane.ws && lane.ws.readyState === 1 && !lane.failing;
  };

  DataChannel.prototype._waitForSend = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      function check() {
        if (self.closed) {
          reject(dataError("CHANNEL_CLOSED", "Data channel " + self.id + " is closed"));
          return;
        }
        if (self.ready && self.sendCredit > 0 && self._laneOpen()) {
          resolve();
          return;
        }
        self.sendWaiters.push(check);
      }
      check();
    });
  };

  DataChannel.prototype._waitForLane = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      function check() {
        if (self.closed) {
          reject(dataError("CHANNEL_CLOSED", "Data channel " + self.id + " is closed"));
          return;
        }
        if (self.ready && self._laneOpen()) {
          resolve();
          return;
        }
        self.sendWaiters.push(check);
      }
      check();
    });
  };

  DataChannel.prototype._sendFrame = function (type, payload) {
    var lane = dataLanes.get(this.lane);
    if (!lane || !lane.ws || lane.ws.readyState !== 1 || lane.failing) {
      throw dataError("DATA_DISCONNECTED", "The data lane is not connected");
    }
    lane.ws.send(encodeDataFrame(type, this.id, payload));
  };

  DataChannel.prototype.markReady = function (credit) {
    if (this.closed) return;
    this.ready = true;
    this.addSendCredit(credit);
  };

  DataChannel.prototype.addSendCredit = function (bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return;
    this.sendCredit += Math.floor(n);
    if (this.sendCredit > 16 * 1024 * 1024) this.sendCredit = 16 * 1024 * 1024;
    this._wakeSenders();
  };

  DataChannel.prototype.write = function (data) {
    if (!this.outbound) {
      return Promise.reject(dataError("CHANNEL_CLOSED", "Channel " + this.id + " is not writable"));
    }
    var bytes;
    if (typeof data === "string") bytes = dataEncoder.encode(data);
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      return Promise.reject(new TypeError("write expects a string, ArrayBuffer or typed array"));
    }
    if (bytes.byteLength === 0) return Promise.resolve();
    var self = this;
    return this._enqueue(function () {
      return self._writeNow(bytes);
    });
  };

  DataChannel.prototype._writeNow = async function (bytes) {
    var offset = 0;
    while (offset < bytes.byteLength) {
      await this._waitForSend();
      if (this.closed || this.localFinished) {
        throw dataError("CHANNEL_CLOSED", "Channel " + this.id + " closed while writing");
      }
      var budget = Math.min(this.sendCredit, bytes.byteLength - offset, DATA_MAX_FRAME);
      if (budget <= 0) continue;
      var chunk = bytes.subarray(offset, offset + budget);
      this.sendCredit -= budget;
      this._sendFrame(1, chunk);
      offset += budget;
    }
  };

  DataChannel.prototype.finish = function () {
    var self = this;
    if (!this.outbound) return Promise.resolve();
    return this._enqueue(async function () {
      if (self.closed || self.localFinished) return;
      await self._waitForLane();
      if (self.closed) throw dataError("CHANNEL_CLOSED", "Channel " + self.id + " is closed");
      self._sendFrame(2, new Uint8Array(0));
      self.localFinished = true;
      await self.donePromise;
      self._maybeFinish();
    });
  };

  DataChannel.prototype.abort = function (reason) {
    this._resetLocal(reason || "cancelled", true);
  };

  DataChannel.prototype.receive = function (payload) {
    if (this.closed) return;
    if (!this.inbound || payload.byteLength === 0) {
      if (payload.byteLength === 0) return;
      this._resetLocal("unexpected data", true);
      return;
    }
    if (this.remoteFinished) {
      this._resetLocal("data received after END", true);
      return;
    }
    if (payload.byteLength > this.recvAllowance) {
      this._resetLocal("data exceeded the credit window", true);
      return;
    }
    this.recvAllowance -= payload.byteLength;
    this.queue.push(payload);
    this._pump();
  };

  DataChannel.prototype.receiveEnd = function () {
    if (this.closed) return;
    if (!this.inbound || this.remoteFinished) {
      this._resetLocal("unexpected END frame", true);
      return;
    }
    this.remoteFinished = true;
    this._pump();
  };

  DataChannel.prototype._pump = function () {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    var self = this;
    (async function () {
      try {
        while (self.queue.length && !self.closed) {
          var chunk = self.queue.shift();
          try {
            if (self.onData) await self.onData(chunk);
          } catch (error) {
            self._resetLocal("channel consumer failed: " + (error && error.message), true);
            return;
          }
          if (self.closed) return;
          self.consumedPending += chunk.byteLength;
          if (self.consumedPending >= self.creditThreshold) self._flushCredit();
          else if (!self.creditTimer) {
            self.creditTimer = setTimeout(function () {
              self.creditTimer = null;
              self._flushCredit();
            }, 16);
          }
        }
        if (!self.closed && self.queue.length === 0 && self.remoteFinished) {
          if (self.onFinish) {
            try {
              await self.onFinish();
            } catch (error) {
              self._resetLocal("channel finish failed: " + (error && error.message), true);
              return;
            }
          }
        }
      } finally {
        self.pumping = false;
        if (!self.closed) {
          if (self.queue.length) self._pump();
          else self._maybeFinish();
        }
      }
    })();
  };

  DataChannel.prototype._flushCredit = function () {
    if (this.creditTimer) {
      clearTimeout(this.creditTimer);
      this.creditTimer = null;
    }
    if (this.closed || this.consumedPending <= 0) return;
    var bytes = this.consumedPending;
    this.consumedPending = 0;
    this.recvAllowance += bytes;
    notifyControl("channel.credit", { id: this.id, bytes: bytes });
  };

  DataChannel.prototype._maybeFinish = function () {
    if (this.closed || !this.localFinished || !this.remoteFinished) return;
    if (this.queue.length || this.pumping) return;
    this._close("done", false, false);
  };

  DataChannel.prototype._onRemoteDone = function () {
    if (this.closed) return;
    this.remoteFinished = true;
    this.resolveDone();
    this._maybeFinish();
  };

  DataChannel.prototype._onRemoteReset = function (reason) {
    if (this.closed) return;
    this.remoteFinished = true;
    this._close(String(reason || "reset"), true, false);
  };

  DataChannel.prototype._resetLocal = function (reason, notifyPeer) {
    if (this.closed) return;
    this._close(String(reason || "reset"), true, notifyPeer);
  };

  DataChannel.prototype._close = function (reason, failed, notifyPeer) {
    if (this.closed) return;
    this.closed = true;
    if (this.creditTimer) {
      clearTimeout(this.creditTimer);
      this.creditTimer = null;
    }
    dataChannels.delete(this.id);
    var lane = dataLanes.get(this.lane);
    if (lane) lane.channels.delete(this.id);
    this._wakeSenders();
    if (failed) {
      this.rejectDone(dataError("CHANNEL_RESET", "Data channel " + this.id + ": " + reason));
      if (this.onReset) {
        try {
          this.onReset(reason);
        } catch (error) {
          // Reset cleanup must not throw out of the channel state machine.
        }
      }
    } else {
      this.resolveDone();
    }
    if (notifyPeer) {
      notifyControl("channel.reset", { id: this.id, reason: String(reason).slice(0, 200) });
    }
  };

  async function ensureDataLane(lane) {
    var entry = dataLanes.get(lane);
    if (entry && entry.ws && entry.ws.readyState === 1) return;
    if (entry && entry.opening) return await entry.opening;
    if (!entry) {
      entry = { ws: null, opening: null, channels: new Set(), failing: false };
      dataLanes.set(lane, entry);
    }
    entry.opening = (async function () {
      var info = await invoke("data.connect", { lane: lane });
      await new Promise(function (resolve, reject) {
        var ws = new WebSocket(info.url);
        ws.binaryType = "arraybuffer";
        var opened = false;
        entry.ws = ws;
        ws.onopen = function () {
          opened = true;
          if (dataLanes.get(lane) !== entry) {
            try {
              ws.close();
            } catch (error) {}
            return;
          }
          resolve();
        };
        ws.onmessage = function (event) {
          if (!(event.data instanceof ArrayBuffer)) {
            try {
              ws.close(1003, "Binary frames only");
            } catch (error) {}
            return;
          }
          try {
            var frame = readDataFrame(event.data);
            var channel = dataChannels.get(frame.id);
            if (!channel || channel.lane !== lane) return;
            if (frame.type === 1) channel.receive(frame.payload);
            else channel.receiveEnd();
          } catch (error) {
            try {
              ws.close(1002, String((error && error.message) || error));
            } catch (_) {}
          }
        };
        ws.onclose = function () {
          if (entry.ws === ws) entry.ws = null;
          if (dataLanes.get(lane) === entry) failDataLane(lane, "data connection closed");
          if (!opened) reject(dataError("DATA_CONNECT_FAILED", "The data lane failed to open"));
        };
        ws.onerror = function () {};
      });
    })().catch(function (error) {
      if (dataLanes.get(lane) === entry) dataLanes.delete(lane);
      throw error;
    }).finally(function () {
      entry.opening = null;
    });
    return await entry.opening;
  }

  function failDataLane(lane, reason) {
    var entry = dataLanes.get(lane);
    if (!entry) return;
    entry.failing = true;
    dataLanes.delete(lane);
    var ws = entry.ws;
    entry.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch (error) {}
    }
    var ids = Array.from(entry.channels);
    entry.channels.clear();
    for (var i = 0; i < ids.length; i += 1) {
      var channel = dataChannels.get(ids[i]);
      if (channel) channel._onRemoteReset(reason);
    }
  }

  function resetDataPlane(reason) {
    var lanes = Array.from(dataLanes.keys());
    for (var i = 0; i < lanes.length; i += 1) failDataLane(lanes[i], reason);
  }

  function handleDataNotification(method, params) {
    if (method !== "channel.credit" && method !== "channel.reset" && method !== "channel.done") {
      return false;
    }
    var channel = dataChannels.get(Number(params && params.id));
    if (!channel) return true;
    if (method === "channel.credit") channel.addSendCredit(params.bytes);
    else if (method === "channel.done") channel._onRemoteDone();
    else channel._onRemoteReset(params && params.reason);
    return true;
  }

  async function attachDataChannel(options) {
    if (!options || (options.direction !== "read" && options.direction !== "write" && options.direction !== "rw")) {
      throw dataError("BAD_REQUEST", "attachDataChannel needs a read, write or rw direction");
    }
    var lane = options.lane;
    if (lane !== "interactive" && lane !== "bulk") {
      throw dataError("BAD_REQUEST", "Unknown data lane: " + lane);
    }
    await ensureDataLane(lane);
    if (dataChannels.has(options.id)) {
      throw dataError("BAD_REQUEST", "Channel " + options.id + " is already attached");
    }
    var entry = dataLanes.get(lane);
    if (!entry) throw dataError("DATA_DISCONNECTED", "The data lane is not connected");
    var channel = new DataChannel(options.id, lane, options.direction, options);
    dataChannels.set(channel.id, channel);
    entry.channels.add(channel.id);
    try {
      // For an inbound channel the receive allowance is installed before the
      // ready call: the shell may send DATA as soon as it processes ready,
      // before its reply has reached this page.
      var reply = await invoke("channel.ready", {
        id: channel.id,
        windowBytes: channel.windowBytes,
      });
      channel.markReady(reply && reply.credit);
      return channel;
    } catch (error) {
      channel._resetLocal("ready failed: " + ((error && error.message) || error), false);
      throw error;
    }
  }

  function on(name, handler) {
    if (typeof handler !== "function") {
      throw new TypeError("Mio.on requires a handler function");
    }
    var bucket = listeners.get(name);
    if (!bucket) {
      bucket = new Set();
      listeners.set(name, bucket);
    }
    bucket.add(handler);
    return function () {
      bucket.delete(handler);
      if (bucket.size === 0) listeners.delete(name);
    };
  }

  function off(name, handler) {
    var bucket = listeners.get(name);
    if (!bucket) return;
    bucket.delete(handler);
    if (bucket.size === 0) listeners.delete(name);
  }

  function once(name, handler) {
    var unsubscribe = on(name, function (data) {
      unsubscribe();
      handler(data);
    });
    return unsubscribe;
  }

  function dispatch(name, data) {
    var bucket = listeners.get(name);
    if (!bucket) return;
    for (var handler of Array.from(bucket)) {
      try {
        handler(data);
      } catch (error) {
        console.error("[Mio] event handler failed", name, error);
      }
    }
  }

  // Console output and uncaught errors go to logs/mio.log: release builds have
  // no devtools, and this is the only place a user can look afterwards.
  function installDiagnostics() {
    if (window.__MIO_DIAGNOSTICS__) return;
    window.__MIO_DIAGNOSTICS__ = true;

    var queue = [];
    var flushTimer = 0;

    function format(args) {
      return args
        .map(function (value) {
          if (typeof value === "string") return value;
          if (value instanceof Error) return value.stack || value.message;
          try {
            return JSON.stringify(value);
          } catch (_) {
            return String(value);
          }
        })
        .join(" ");
    }

    function flush() {
      if (!queue.length) return;
      var text = queue.join("\n").slice(0, 8000);
      queue = [];
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = 0;
      }
      invoke("app.log", { level: "info", message: text }).catch(function () {});
    }

    // Batch lines: one RPC and one append per burst instead of one per console
    // call. Apps that log during startup would otherwise pay a round trip and
    // a disk write for every message while the page is still painting.
    function forward(level, args) {
      queue.push("[" + level + "] " + format(args).slice(0, 2000));
      if (queue.length >= 40) {
        flush();
        return;
      }
      if (!flushTimer) flushTimer = setTimeout(flush, 250);
    }

    ["log", "info", "warn", "error", "debug"].forEach(function (level) {
      var original = console[level];
      if (typeof original !== "function") return;
      console[level] = function () {
        forward(
          level === "warn"
            ? "warn"
            : level === "error"
              ? "error"
              : level === "debug"
                ? "debug"
                : "info",
          Array.prototype.slice.call(arguments),
        );
        return original.apply(console, arguments);
      };
    });

    window.addEventListener("error", function (event) {
      forward("error", ["uncaught " + (event.message || "error"), event.filename + ":" + event.lineno]);
    });
    window.addEventListener("unhandledrejection", function (event) {
      var reason = event.reason;
      forward("error", ["unhandled rejection", reason && (reason.stack || reason.message) || String(reason)]);
    });
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") flush();
    });
  }

  // The WebView fills the window; pages that want safe margins read these
  // variables (or call platform.insets()). Updates on rotation/cutout changes.
  var root = document.documentElement;

  function setVar(name, value) {
    // Re-writing an unchanged custom property still invalidates style and
    // layout, and the IME dispatches a metrics snapshot on every frame.
    if (root.style.getPropertyValue(name) === value) return;
    root.style.setProperty(name, value);
  }

  /**
   * Layout contract between the shell and the page.
   *
   * The snapshot keeps four things apart — layout, visual, insets, ime — and the
   * variables below mirror those numbers only. Pages do the arithmetic they
   * actually want (for example `max(ime, inset-bottom)`) instead of consuming a
   * derived value that guessed the intent:
   *
   *   --mio-layout-width/height   the window; unchanged when the keyboard opens
   *   --mio-visual-width/height   what is visible; height excludes the keyboard
   *   --mio-inset-*               system bars and cutout, keyboard excluded
   *   --mio-ime-height            keyboard height, 0 when closed
   */
  function installViewport() {
    if (window.__MIO_VIEWPORT__) return;
    window.__MIO_VIEWPORT__ = true;
    root.classList.add("mio-viewport");

    // Coalesce to one write per frame: the IME dispatches a snapshot per frame
    // while it animates, and a custom property write on <html> invalidates the
    // style of the whole tree.
    var queued = null;
    var frame = 0;
    function apply(viewport) {
      if (!viewport) return;
      queued = viewport;
      if (frame) return;
      frame = requestAnimationFrame(function () {
        frame = 0;
        var next = queued;
        queued = null;
        write(next);
      });
    }

    function px(value) {
      return (typeof value === "number" && value > 0 ? value : 0) + "px";
    }

    function write(viewport) {
      if (!viewport) return;
      var insets = viewport.insets || {};
      var ime = viewport.ime || {};
      var layout = viewport.layout || {};
      var visual = viewport.visual || {};
      var sides = ["top", "right", "bottom", "left"];
      for (var i = 0; i < sides.length; i++) {
        setVar("--mio-inset-" + sides[i], px(insets[sides[i]]));
      }
      setVar("--mio-ime-height", px(ime.height));
      setVar("--mio-layout-width", px(layout.width));
      setVar("--mio-layout-height", px(layout.height));
      setVar("--mio-visual-width", px(visual.width));
      setVar("--mio-visual-height", px(visual.height));
    }

    function refresh() {
      invoke("platform.viewport").then(apply).catch(installBrowserViewport);
    }

    refresh();
    ready.then(refresh).catch(function () {});
    on("app.viewport", apply);
  }

  /**
   * Fallback for real browsers and for shells older than `platform.viewport`.
   *
   * Safe-area insets cannot be read from JS there, so the `--mio-inset-*`
   * variables keep their `env()` fallback at the point of use; the keyboard and
   * the visible height still work through `visualViewport`, which is what a
   * desktop browser and an adjustResize WebView provide.
   */
  var browserViewportInstalled = false;
  function installBrowserViewport() {
    if (browserViewportInstalled) return;
    browserViewportInstalled = true;
    var viewport = window.visualViewport;
    if (!viewport) return;
    function update() {
      var layoutHeight = window.innerHeight;
      var ime = Math.max(0, layoutHeight - viewport.height);
      setVar("--mio-ime-height", ime.toFixed(2) + "px");
      setVar("--mio-layout-width", document.documentElement.clientWidth + "px");
      setVar("--mio-layout-height", layoutHeight + "px");
      setVar("--mio-visual-width", viewport.width.toFixed(2) + "px");
      setVar("--mio-visual-height", viewport.height.toFixed(2) + "px");
    }
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
  }

  window.Mio = {
    __mio: true,
    apiVersion: boot.apiVersion || "1.0.0",
    platform: boot.platform || "web",
    app: boot.app || {},
    ready: ready,
    get state() {
      return state;
    },
    invoke: invoke,
    on: on,
    off: off,
    once: once,
    blobUrl: blobUrl,
    readBlob: readBlob,
    writeBlob: writeBlob,
    channels: {
      attach: attachDataChannel
    }
  };

  installDiagnostics();
  installViewport();
  connect();
})();
