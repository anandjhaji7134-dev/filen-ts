(function () {
  "use strict";
  var API = "https://gateway.filen.io/v3/";
  var HOSTS = ["egest.filen.io", "egest.filen.net", "egest.filen-1.net", "egest.filen-2.net", "egest.filen-3.net", "egest.filen-4.net", "egest.filen-5.net", "egest.filen-6.net"];
  var session = null;
  var folders = [];
  var currentFiles = [];
  var currentDirs = [];
  var renderOffset = 0;
  var PAGE_SIZE = 100;
  var mediaSource = null;
  var objectUrl = null;
  var cloudSocket = null;
  var cloudPollTimer = null;
  var cloudAudioContext = null;
  var cloudAudioProcessor = null;
  var cloudAudioQueue = [];
  var cloudAudioOffset = 0;
  var cloudAudioBytes = 0;
  var cloudFrameSequence = 0;
  var cloudFile = null;
  var cloudLastInput = "";
  var cloudReady = false;
  var cloudErrorReceived = false;
  var elements = {
    login: document.getElementById("login"), drive: document.getElementById("drive"),
    viewer: document.getElementById("viewer"), items: document.getElementById("items"),
    status: document.getElementById("status"), crumbs: document.getElementById("crumbs"),
    signout: document.getElementById("signout"), form: document.getElementById("login-form"),
    email: document.getElementById("email"), password: document.getElementById("password"),
    code: document.getElementById("code"), codeLabel: document.getElementById("code-label"),
    loginButton: document.getElementById("login-button"), loginError: document.getElementById("login-error")
  };
  function byId(id) { return document.getElementById(id); }
  function show(node, yes) { node.className = yes ? node.className.replace(/\s*hidden\b/g, "") : (node.className.indexOf("hidden") < 0 ? node.className + " hidden" : node.className); }
  function message(text) { elements.status.textContent = text || ""; }
  function loginError(text) { elements.loginError.textContent = text || ""; }
  function bytesToHex(bytes) {
    var out = "", i;
    for (i = 0; i < bytes.length; i++) { out += ("0" + bytes[i].toString(16)).slice(-2); }
    return out;
  }
  function hexToBytes(hex) {
    var out = new Uint8Array(hex.length / 2), i;
    for (i = 0; i < out.length; i++) { out[i] = parseInt(hex.substr(i * 2, 2), 16); }
    return out;
  }
  function base64ToBytes(text) {
    var binary = atob(text), out = new Uint8Array(binary.length), i;
    for (i = 0; i < binary.length; i++) { out[i] = binary.charCodeAt(i); }
    return out;
  }
  function bytesToBase64(bytes) {
    var binary = "", i;
    for (i = 0; i < bytes.length; i++) { binary += String.fromCharCode(bytes[i]); }
    return btoa(binary);
  }
  function derive(password, salt, iterations, length) {
    var enc = new TextEncoder();
    return window.crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"])
      .then(function (key) {
        return window.crypto.subtle.deriveBits({ name: "PBKDF2", salt: enc.encode(salt), iterations: iterations, hash: "SHA-512" }, key, length * 8);
      }).then(function (bits) { return new Uint8Array(bits); });
  }
  function keyFromHex(hex) {
    var raw;
    if (hex.length === 32) { raw = new TextEncoder().encode(hex); }
    else if (hex.length === 64) { raw = new TextEncoder().encode(hex); }
    else { return Promise.reject(new Error("Unsupported encryption key.")); }
    return window.crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]);
  }
  function metadataKey(hex) {
    if (hex.length === 32) { return keyFromHex(hex); }
    return derive(hex, hex, 1, 32).then(function (raw) {
      return window.crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]);
    });
  }
  function decryptBlob(keyHex, nonce, cipher) {
    return metadataKey(keyHex).then(function (key) {
      return window.crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, cipher);
    });
  }
  function decryptMetadata(encrypted, keys) {
    if (typeof encrypted !== "string" || encrypted.substr(0, 3) !== "002") {
      return Promise.reject(new Error("Unsupported encrypted metadata."));
    }
    var nonce = new TextEncoder().encode(encrypted.substr(3, 12));
    var cipher = base64ToBytes(encrypted.substr(15));
    var index = 0;
    function nextKey() {
      if (index >= keys.length) { return Promise.reject(new Error("Could not decrypt file metadata.")); }
      var key = keys[index++];
      return decryptBlob(key, nonce, cipher).then(function (plain) {
        return JSON.parse(new TextDecoder().decode(plain));
      }).catch(nextKey);
    }
    return nextKey();
  }
  function jsonRequest(url, method, body, token) {
    var headers = { "Content-Type": "application/json" };
    if (token) { headers.Authorization = "Bearer " + token; }
    return fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (response) {
        return response.json().then(function (data) {
          if (!response.ok || data.status === false || !data.data) {
            throw new Error(data.message || data.code || "Filen request failed (" + response.status + ").");
          }
          return data.data;
        });
      }).catch(function (error) {
        if (error && error.name === "TypeError") {
          throw new Error("Could not reach Filen. Check the TV's internet connection. The browser may also block requests from a file:// app (CORS).");
        }
        throw error;
      });
  }
  function signIn(twoFactor) {
    var email = elements.email.value.replace(/^\s+|\s+$/g, "");
    var rawPassword = elements.password.value;
    elements.loginButton.disabled = true;
    elements.loginButton.textContent = "Signing in...";
    loginError("");
    message("");
    if (!window.crypto || !window.crypto.subtle || !window.TextEncoder || !window.TextDecoder) {
      loginError("Secure password derivation is unavailable in this TV browser. Update the TV software or use a supported browser.");
      elements.loginButton.disabled = false;
      elements.loginButton.textContent = "Sign in";
      return Promise.resolve();
    }
    return jsonRequest(API + "auth/info", "POST", { email: email }).then(function (info) {
      if (info.authVersion !== 2) { throw new Error("This lightweight app supports Filen auth version 2 accounts only."); }
      if (typeof info.salt !== "string" || !info.salt) { throw new Error("Filen did not return the password salt required to sign in."); }
      return derive(rawPassword, info.salt, 200000, 64).then(function (derived) {
        var masterKey = bytesToHex(derived.subarray(0, 32));
        var passHex = bytesToHex(derived.subarray(32));
        return window.crypto.subtle.digest("SHA-512", new TextEncoder().encode(passHex)).then(function (hash) {
          var body = { email: email, password: bytesToHex(new Uint8Array(hash)), authVersion: 2, twoFactorCode: twoFactor || "XXXXXX" };
          return jsonRequest(API + "login", "POST", body).then(function (login) {
            return jsonRequest(API + "user/masterKeys", "POST", { masterKeys: masterKey }, login.apiKey).then(function (result) {
              return decryptMetadata(result.keys, [masterKey]).then(function (updatedKeys) {
                var masterKeys = updatedKeys.split("|");
                if (masterKeys.indexOf(masterKey) < 0) { masterKeys.unshift(masterKey); }
                return jsonRequest(API + "user/baseFolder", "GET", null, login.apiKey).then(function (root) {
                  session = { token: login.apiKey, keys: masterKeys, root: root.uuid };
                  folders = [{ uuid: root.uuid, name: "My Files" }];
                  elements.password.value = "";
                  show(elements.login, false);
                  show(elements.drive, true);
                  show(elements.signout, true);
                  listFolder(root.uuid);
                });
              });
            });
          });
        });
      });
    }).catch(function (error) {
      if (/enter2fa|wrong2fa|two.factor|2fa|authenticator|verification code/i.test(error.message)) {
        show(elements.code, true); show(elements.codeLabel, true);
        loginError(/wrong2fa/i.test(error.message) ? "That code was not accepted. Check it and try again." : "Enter your authenticator or recovery code, then sign in again.");
      } else {
        loginError(error.message || "Sign in failed. Please try again.");
      }
    }).then(function () {
      elements.loginButton.disabled = false;
      elements.loginButton.textContent = "Sign in";
    });
  }
  function renderCrumbs() {
    elements.crumbs.innerHTML = "";
    folders.forEach(function (folder, index) {
      if (index) {
        var sep = document.createElement("span"); sep.textContent = "/"; elements.crumbs.appendChild(sep);
      }
      var button = document.createElement("button");
      button.textContent = folder.name;
      button.onclick = function () { folders = folders.slice(0, index + 1); listFolder(folder.uuid); };
      elements.crumbs.appendChild(button);
    });
  }
  function listFolder(uuid) {
    if (!session) { return; }
    message("Loading folder...");
    elements.items.innerHTML = "";
    renderCrumbs();
    jsonRequest(API + "dir/content", "POST", { uuid: uuid }, session.token).then(function (data) {
      var dirs = data.folders || data.dirs || [];
      var files = data.uploads || data.files || [];
      var pending = Promise.resolve();
      currentDirs = [];
      currentFiles = [];
      dirs.forEach(function (dir) {
        pending = pending.then(function () { return decryptMetadata(dir.name, session.keys); }).then(function (meta) {
          currentDirs.push({ uuid: dir.uuid, name: meta.name || dir.uuid });
        }).catch(function () { currentDirs.push({ uuid: dir.uuid, name: dir.uuid }); });
      });
      files.forEach(function (file) {
        pending = pending.then(function () { return decryptMetadata(file.metadata, session.keys); }).then(function (meta) {
          currentFiles.push({ raw: file, name: meta.name || file.uuid, mime: meta.mime || "application/octet-stream", key: meta.key, size: Number(meta.size || file.size || 0) });
        }).catch(function () { currentFiles.push({ raw: file, name: file.uuid, mime: "application/octet-stream", key: null, size: Number(file.size || 0) }); });
      });
      return pending;
    }).then(function () {
      currentDirs.sort(function (a, b) { return a.name.localeCompare(b.name); });
      currentFiles.sort(function (a, b) { return a.name.localeCompare(b.name); });
      renderOffset = 0;
      renderItems();
      var first = elements.items.querySelector("button");
      if (first) { first.focus(); }
    }).catch(function (error) { message(error.message || "Could not load this folder."); });
  }
  function renderItems() {
    var all = [], end, i;
    elements.items.innerHTML = "";
    currentDirs.forEach(function (dir) { all.push({ type: "directory", value: dir }); });
    currentFiles.forEach(function (file) { all.push({ type: "file", value: file }); });
    end = Math.min(renderOffset + PAGE_SIZE, all.length);
    for (i = renderOffset; i < end; i++) {
      if (all[i].type === "directory") {
        (function (dir) { addItem("[DIR]", dir.name, "Folder", function () { folders.push(dir); listFolder(dir.uuid); }); }(all[i].value));
      } else {
        (function (file) {
          var kind = file.mime.indexOf("image/") === 0 ? "[IMG]" : (file.mime.indexOf("video/") === 0 ? "[VIDEO]" : (file.mime.indexOf("audio/") === 0 ? "[AUDIO]" : "[FILE]"));
          addItem(kind, file.name, sizeText(file.size), function () { openFile(file); });
        }(all[i].value));
      }
    }
    if (renderOffset > 0) {
      addItem("PREV", "Previous page", "Items " + (renderOffset + 1) + "-" + end + " of " + all.length, function () { renderOffset = Math.max(0, renderOffset - PAGE_SIZE); renderItems(); });
    }
    if (end < all.length) {
      addItem("NEXT", "Next page", "Items " + (renderOffset + 1) + "-" + end + " of " + all.length, function () { renderOffset += PAGE_SIZE; renderItems(); });
    }
    message(all.length ? "" : "This folder is empty.");
  }
  function addItem(icon, name, detail, action) {
    var button = document.createElement("button");
    button.className = "item";
    var symbol = document.createElement("span"); symbol.className = "item-icon"; symbol.textContent = icon;
    var title = document.createElement("span"); title.className = "item-name"; title.textContent = name;
    var info = document.createElement("span"); info.className = "item-detail"; info.textContent = detail;
    button.appendChild(symbol); button.appendChild(title); button.appendChild(info);
    button.onclick = action; elements.items.appendChild(button);
  }
  function sizeText(size) {
    if (size < 1024) { return size + " B"; }
    if (size < 1048576) { return Math.round(size / 1024) + " KB"; }
    return (size / 1048576).toFixed(1) + " MB";
  }
  function fetchChunk(file, index) {
    var url = "https://" + HOSTS[index % HOSTS.length] + "/" +
      encodeURIComponent(file.raw.region) + "/" + encodeURIComponent(file.raw.bucket) + "/" + file.raw.uuid + "/" + index;
    return fetch(url, { headers: { Authorization: "Bearer " + session.token } }).then(function (response) {
      if (!response.ok) { throw new Error("Unable to load media (" + response.status + ")."); }
      return response.arrayBuffer();
    }).then(function (encrypted) {
      var bytes = new Uint8Array(encrypted);
      if (bytes.length < 28) { throw new Error("Invalid encrypted media chunk."); }
      return metadataKey(file.key).then(function (key) {
        return window.crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
      });
    });
  }
  function closeViewer() {
    var video = byId("video"), audio = byId("audio"), photo = byId("photo");
    video.pause(); audio.pause();
    video.removeAttribute("src"); audio.removeAttribute("src");
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    if (mediaSource) { try { mediaSource.endOfStream(); } catch (ignore) {} mediaSource = null; }
    photo.removeAttribute("src");
    show(byId("photo-stage"), false); show(video, false); show(audio, false);
    show(elements.viewer, false); show(elements.drive, true);
    message("");
    elements.items.focus();
  }
  function openFile(file) {
    if (/\.(iso|cso)$/i.test(file.name)) {
      openCloudSetup(file);
      return;
    }
    if (!file.key) { message("This item's encryption metadata could not be decrypted."); return; }
    show(elements.drive, false); show(elements.viewer, true);
    byId("viewer-title").textContent = file.name;
    byId("viewer-status").textContent = "Preparing encrypted file...";
    var mime = file.mime.toLowerCase();
    if (mime.indexOf("image/") === 0) { previewPhoto(file); }
    else if (mime.indexOf("video/") === 0 || mime.indexOf("audio/") === 0) { playMedia(file, mime.indexOf("video/") === 0); }
    else { byId("viewer-status").textContent = "Preview is available for photos, video, and audio files."; }
  }
  function openCloudSetup(file) {
    cloudFile = file;
    show(elements.drive, false);
    show(elements.viewer, false);
    show(byId("cloud-player"), true);
    show(byId("cloud-setup"), true);
    show(byId("cloud-frame"), false);
    byId("cloud-title").textContent = file.name;
    byId("cloud-status").textContent = "Start the Cloud PSP session for this Filen file, then connect.";
    byId("cloud-connect").focus();
  }
  function normalizeAxis(value) {
    if (Math.abs(value) < 0.18) { return 0; }
    return Math.max(-1, Math.min(1, value));
  }
  function gamepadPressed(button) {
    return !!button && (button.pressed || button.value > 0.5);
  }
  function readCloudInput(pad) {
    var axes = pad.axes || [];
    return {
      buttons: {
        up: gamepadPressed(pad.buttons[12]), down: gamepadPressed(pad.buttons[13]),
        left: gamepadPressed(pad.buttons[14]), right: gamepadPressed(pad.buttons[15]),
        cross: gamepadPressed(pad.buttons[0]), circle: gamepadPressed(pad.buttons[1]),
        square: gamepadPressed(pad.buttons[2]), triangle: gamepadPressed(pad.buttons[3]),
        l: gamepadPressed(pad.buttons[4]), r: gamepadPressed(pad.buttons[5]),
        select: gamepadPressed(pad.buttons[8]), start: gamepadPressed(pad.buttons[9])
      },
      axes: { x: normalizeAxis(Number(axes[0] || 0)), y: normalizeAxis(Number(axes[1] || 0)) }
    };
  }
  function queueCloudAudio(bytes) {
    var length = bytes.length - (bytes.length % 4), block, i;
    if (!cloudAudioContext || !cloudAudioProcessor || !length) { return; }
    block = new Float32Array(length / 2);
    for (i = 0; i < length; i += 2) {
      block[i / 2] = (bytes[i] | (bytes[i + 1] << 8));
      if (block[i / 2] > 32767) { block[i / 2] -= 65536; }
      block[i / 2] /= 32768;
    }
    cloudAudioQueue.push(block);
    cloudAudioBytes += length;
    while (cloudAudioBytes > 48000 && cloudAudioQueue.length > 1) {
      cloudAudioBytes -= cloudAudioQueue.shift().byteLength;
      cloudAudioOffset = 0;
    }
  }
  function releaseCloudAudio() {
    cloudAudioQueue = []; cloudAudioBytes = 0; cloudAudioOffset = 0;
    if (cloudAudioProcessor) { cloudAudioProcessor.disconnect(); cloudAudioProcessor = null; }
    if (cloudAudioContext) { cloudAudioContext.close(); cloudAudioContext = null; }
  }
  function startCloudAudio() {
    var AudioContextType = window.AudioContext || window.webkitAudioContext;
    var sink;
    if (!AudioContextType) { throw new Error("Audio playback is not supported by this TV."); }
    cloudAudioContext = new AudioContextType();
    cloudAudioProcessor = cloudAudioContext.createScriptProcessor(1024, 0, 2);
    cloudAudioProcessor.onaudioprocess = function (event) {
      var left = event.outputBuffer.getChannelData(0), right = event.outputBuffer.getChannelData(1), i, block, sample;
      for (i = 0; i < left.length; i++) {
        if (!cloudAudioQueue.length) { left[i] = 0; right[i] = 0; continue; }
        block = cloudAudioQueue[0];
        sample = cloudAudioOffset;
        left[i] = block[sample] || 0;
        right[i] = block[sample + 1] || 0;
        cloudAudioOffset += 2;
        if (cloudAudioOffset >= block.length) {
          cloudAudioQueue.shift();
          cloudAudioBytes -= block.byteLength;
          cloudAudioOffset = 0;
        }
      }
    };
    sink = cloudAudioContext.createGain();
    cloudAudioProcessor.connect(sink);
    sink.connect(cloudAudioContext.destination);
    if (cloudAudioContext.resume) { cloudAudioContext.resume(); }
  }
  function pollCloudGamepad() {
    var pads = navigator.getGamepads ? navigator.getGamepads() : null;
    var pad = null, value, index;
    if (!cloudReady || !cloudSocket || cloudSocket.readyState !== 1) { return; }
    if (pads) {
      for (index = 0; index < pads.length; index++) {
        if (pads[index] && pads[index].connected !== false) { pad = pads[index]; break; }
      }
    }
    if (!pad) {
      value = JSON.stringify({
        buttons: { up: false, down: false, left: false, right: false, cross: false, circle: false, square: false, triangle: false, l: false, r: false, select: false, start: false },
        axes: { x: 0, y: 0 }
      });
      if (value !== cloudLastInput) {
        cloudSocket.send(JSON.stringify({ type: "input", state: JSON.parse(value) }));
        cloudLastInput = value;
      }
      byId("cloud-status").textContent = "Waiting for a connected gamepad...";
      return;
    }
    value = JSON.stringify(readCloudInput(pad));
    if (value !== cloudLastInput) {
      cloudSocket.send(JSON.stringify({ type: "input", state: JSON.parse(value) }));
      cloudLastInput = value;
    }
  }
  function drawCloudFrame(jpeg) {
    var canvas = byId("cloud-frame"), context = canvas.getContext("2d");
    var image = new Image(), sequence = ++cloudFrameSequence;
    var url = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
    image.onload = function () {
      if (sequence === cloudFrameSequence) {
        if (canvas.width !== image.width || canvas.height !== image.height) {
          canvas.width = image.width;
          canvas.height = image.height;
        }
        context.imageSmoothingEnabled = true;
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
      }
      URL.revokeObjectURL(url);
    };
    image.onerror = function () { URL.revokeObjectURL(url); };
    image.src = url;
  }
  function connectCloud() {
    var url = byId("cloud-url").value.replace(/^\s+|\s+$/g, "");
    var token = byId("cloud-token").value.replace(/^\s+|\s+$/g, "");
    var parsed;
    if (!cloudFile || !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) {
      byId("cloud-status").textContent = "Enter the runner's secure session token (32-256 URL-safe characters).";
      byId("cloud-token").focus();
      return;
    }
    try { parsed = new URL(url); } catch (ignore) { parsed = null; }
    if (!parsed || (parsed.protocol !== "wss:" && !(parsed.protocol === "ws:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"))) || parsed.pathname !== "/stream" || parsed.search || parsed.hash) {
      byId("cloud-status").textContent = "Enter a secure wss:// runner URL ending in /stream.";
      byId("cloud-url").focus();
      return;
    }
    try { startCloudAudio(); } catch (error) {
      byId("cloud-status").textContent = error.message;
      return;
    }
    byId("cloud-connect").disabled = true;
    byId("cloud-status").textContent = "Connecting to Cloud Runner...";
    cloudReady = false;
    cloudLastInput = "";
    cloudErrorReceived = false;
    try { cloudSocket = new WebSocket(url, ["filen-psp", token]); }
    catch (error) {
      byId("cloud-connect").disabled = false;
      byId("cloud-status").textContent = "Could not open the secure stream.";
      return;
    }
    cloudSocket.binaryType = "arraybuffer";
    cloudSocket.onopen = function () {
      cloudSocket.send(JSON.stringify({ type: "hello", file_uuid: cloudFile.raw.uuid }));
    };
    cloudSocket.onmessage = function (event) {
      var messageData, bytes, type;
      if (typeof event.data === "string") {
        try { messageData = JSON.parse(event.data); } catch (ignore) { messageData = {}; }
        if (messageData.type === "ready") {
          if (messageData.file_uuid !== cloudFile.raw.uuid) {
            cloudErrorReceived = true;
            byId("cloud-status").textContent = "The runner opened a different game file.";
            cloudSocket.close();
            return;
          }
          cloudReady = true;
          show(byId("cloud-setup"), false);
          show(byId("cloud-frame"), true);
          byId("cloud-status").textContent = "Cloud PSP connected. Press Back to end the session.";
          cloudPollTimer = window.setInterval(pollCloudGamepad, 33);
        } else if (messageData.type === "error") {
          cloudErrorReceived = true;
          byId("cloud-status").textContent = messageData.message || "The Cloud Runner rejected this session.";
        }
        return;
      }
      bytes = new Uint8Array(event.data);
      type = bytes[0];
      if (type === 1 && bytes.length > 1) {
        drawCloudFrame(bytes.subarray(1));
      } else if (type === 2) {
        queueCloudAudio(bytes.subarray(1));
      }
    };
    cloudSocket.onerror = function () {
      cloudErrorReceived = true;
      byId("cloud-status").textContent = "Cloud stream connection failed. Check the URL, token, and active workflow.";
    };
    cloudSocket.onclose = function () {
      cloudReady = false;
      if (cloudPollTimer) { window.clearInterval(cloudPollTimer); cloudPollTimer = null; }
      byId("cloud-connect").disabled = false;
      releaseCloudAudio();
      cloudFrameSequence += 1;
      if (cloudFile) {
        show(byId("cloud-setup"), true);
        show(byId("cloud-frame"), false);
        if (!cloudErrorReceived) { byId("cloud-status").textContent = "Cloud session ended."; }
      }
    };
  }
  function stopCloud() {
    if (cloudPollTimer) { window.clearInterval(cloudPollTimer); cloudPollTimer = null; }
    if (cloudSocket && cloudSocket.readyState === 1) {
      try { cloudSocket.send(JSON.stringify({ type: "stop" })); } catch (ignore) {}
      cloudSocket.close();
    } else if (cloudSocket) { cloudSocket.close(); }
    cloudSocket = null;
    cloudReady = false;
    cloudFile = null;
    releaseCloudAudio();
    cloudFrameSequence += 1;
    byId("cloud-token").value = "";
    show(byId("cloud-player"), false);
    show(elements.drive, true);
    elements.items.focus();
  }
  function previewPhoto(file) {
    if (file.size > 48 * 1024 * 1024) { byId("viewer-status").textContent = "Photo is larger than the 48 MB preview limit."; return; }
    var chunks = [], index = 0, count = Number(file.raw.chunks || Math.ceil(file.size / 1048576));
    function next() {
      if (index >= count) {
        var blob = new Blob(chunks, { type: file.mime });
        objectUrl = URL.createObjectURL(blob);
        byId("photo").src = objectUrl; show(byId("photo-stage"), true);
        byId("viewer-status").textContent = "";
        chunks = [];
        return;
      }
      fetchChunk(file, index++).then(function (plain) { chunks.push(plain); next(); }).catch(function (error) { byId("viewer-status").textContent = error.message; });
    }
    next();
  }
  function playMedia(file, isVideo) {
    var media = isVideo ? byId("video") : byId("audio");
    var count = Number(file.raw.chunks || Math.ceil(file.size / 1048576));
    var index = 0, busy = false, ended = false;
    if (!window.MediaSource || !window.MediaSource.isTypeSupported(file.mime)) {
      byId("viewer-status").textContent = "This TV cannot play this media format.";
      return;
    }
    mediaSource = new MediaSource();
    objectUrl = URL.createObjectURL(mediaSource);
    media.src = objectUrl;
    show(media, true);
    mediaSource.addEventListener("sourceopen", function () {
      var sourceBuffer;
      try { sourceBuffer = mediaSource.addSourceBuffer(file.mime); }
      catch (error) { byId("viewer-status").textContent = "This TV cannot stream this media format."; return; }
      byId("viewer-status").textContent = "";
      function pump() {
        if (busy || sourceBuffer.updating || ended || index >= count) { return; }
        busy = true;
        fetchChunk(file, index++).then(function (plain) {
          sourceBuffer.appendBuffer(plain);
          busy = false;
        }).catch(function (error) { busy = false; byId("viewer-status").textContent = error.message; ended = true; });
      }
      sourceBuffer.addEventListener("updateend", function () {
        var cutoff = media.currentTime - 30;
        if (cutoff > 0 && sourceBuffer.buffered.length && sourceBuffer.buffered.start(0) < cutoff) {
          sourceBuffer.remove(sourceBuffer.buffered.start(0), cutoff);
          return;
        }
        if (index >= count && !busy) {
          ended = true;
          if (mediaSource.readyState === "open") { mediaSource.endOfStream(); }
        } else { pump(); }
      });
      pump();
    });
  }
  function signOut() {
    if (byId("cloud-player").className.indexOf("hidden") < 0) { stopCloud(); }
    closeViewer();
    session = null; folders = []; currentFiles = []; currentDirs = [];
    elements.email.value = ""; elements.password.value = ""; elements.code.value = "";
    show(elements.code, false); show(elements.codeLabel, false);
    show(elements.drive, false); show(elements.signout, false); show(elements.login, true);
    message(""); elements.email.focus();
  }
  elements.form.onsubmit = function (event) {
    event.preventDefault();
    var code = elements.code.className.indexOf("hidden") < 0 ? elements.code.value.replace(/\s/g, "") : "";
    return signIn(code);
  };
  byId("close-viewer").onclick = closeViewer;
  byId("cloud-connect").onclick = connectCloud;
  byId("cloud-back").onclick = stopCloud;
  elements.signout.onclick = signOut;
  document.addEventListener("keydown", function (event) {
    var code = event.keyCode || event.which;
    if (code === 461 || code === 27 || (code === 8 && event.target.tagName !== "INPUT")) {
      if (byId("cloud-player").className.indexOf("hidden") < 0) { event.preventDefault(); stopCloud(); return; }
      if (!elements.viewer.className.match(/\bhidden\b/)) { event.preventDefault(); closeViewer(); return; }
      if (folders.length > 1) {
        event.preventDefault(); folders.pop();
        listFolder(folders[folders.length - 1].uuid); return;
      }
      if (session) { event.preventDefault(); signOut(); }
      return;
    }
    if (code < 37 || code > 40 || (event.target.tagName === "INPUT" && (code === 37 || code === 39))) { return; }
    var all = Array.prototype.slice.call(document.querySelectorAll("button:not(:disabled), input:not(:disabled)"));
    var current = document.activeElement, rect = current.getBoundingClientRect(), candidates = [], i, r, dx, dy, primary, secondary;
    for (i = 0; i < all.length; i++) {
      if (all[i] === current || all[i].offsetParent === null) { continue; }
      r = all[i].getBoundingClientRect(); dx = r.left + r.width / 2 - (rect.left + rect.width / 2); dy = r.top + r.height / 2 - (rect.top + rect.height / 2);
      if ((code === 37 && dx < -2) || (code === 39 && dx > 2) || (code === 38 && dy < -2) || (code === 40 && dy > 2)) {
        primary = Math.abs(code === 37 || code === 39 ? dx : dy);
        secondary = Math.abs(code === 37 || code === 39 ? dy : dx);
        candidates.push({ node: all[i], score: primary + secondary * 2 });
      }
    }
    candidates.sort(function (a, b) { return a.score - b.score; });
    if (candidates.length) { event.preventDefault(); candidates[0].node.focus(); }
  });
  if (!window.crypto || !window.crypto.subtle || !window.fetch || !window.TextEncoder) {
    loginError("Secure browser APIs are unavailable. Sign in may fail on this TV; check your network and browser support.");
  }
  elements.email.focus();
}());
