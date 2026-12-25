"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { decryptMetadata, encryptionKey, UUID } = require("./server");

function encryptedMetadata(plainText, keyText) {
  const nonceValues = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const nonce = Buffer.from(Array.from(crypto.randomBytes(12), (value) => nonceValues[value % nonceValues.length]).join(""), "ascii");
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(keyText), nonce);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return "002" + nonce.toString("ascii") + encrypted.toString("base64");
}

test("decrypts authenticated Filen metadata with a generated test key", () => {
  const key = crypto.randomBytes(32).toString("hex");
  const plaintext = "first-key|second-key";
  assert.equal(decryptMetadata(encryptedMetadata(plaintext, key), [key]), plaintext);
});

test("rejects corrupted metadata and unsupported keys", () => {
  const key = crypto.randomBytes(32).toString("hex");
  const encrypted = encryptedMetadata("metadata", key);
  assert.throws(() => decryptMetadata(encrypted, [crypto.randomBytes(32).toString("hex")]));
  assert.throws(() => encryptionKey("short"));
});

test("accepts only canonical UUID-shaped folder and file IDs", () => {
  assert.equal(UUID.test("a8a2eb9f-c5a4-4b6c-8dd3-21ae60d6ab1f"), true);
  assert.equal(UUID.test("../../etc/passwd"), false);
});
