"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("shows network and CORS failures on the visible login panel", async () => {
  const elements = new Map();
  const ids = [
    "login", "drive", "viewer", "items", "status", "crumbs", "signout", "login-form",
    "email", "password", "code", "code-label", "login-button", "login-error",
    "close-viewer", "cloud-connect", "cloud-back", "cloud-player"
  ];
  for (const id of ids) {
    elements.set(id, {
      className: "",
      textContent: "",
      value: "",
      focus() {},
      addEventListener() {},
      removeAttribute() {}
    });
  }
  elements.get("email").value = "user@example.com";
  elements.get("password").value = "not-a-real-password";
  const document = {
    getElementById: id => elements.get(id),
    addEventListener() {}
  };
  const context = {
    document,
    window: { crypto: crypto.webcrypto, TextEncoder, TextDecoder },
    fetch: () => Promise.reject(new TypeError("Failed to fetch")),
    TextEncoder,
    TextDecoder,
    Promise,
    Uint8Array,
    console
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "app.js"), "utf8"), context);

  await elements.get("login-form").onsubmit({ preventDefault() {} });

  assert.match(elements.get("login-error").textContent, /Could not reach Filen.*CORS/);
  assert.equal(elements.get("login-button").disabled, false);
  assert.equal(elements.get("login-button").textContent, "Sign in");
});
