import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decryptSecret, encryptSecret, hashPassword, maskSecret, verifyPassword } from "../src/crypto.ts";

describe("密码与加密", () => {
  it("密码哈希可校验，错误密码不通过", () => {
    const hash = hashPassword("s3cret-pass");
    assert.match(hash, /^scrypt\$/);
    assert.equal(verifyPassword("s3cret-pass", hash), true);
    assert.equal(verifyPassword("s3cret-pasS", hash), false);
  });

  it("同一密码两次哈希不同（随机盐）", () => {
    assert.notEqual(hashPassword("same-pass"), hashPassword("same-pass"));
  });

  it("坏掉的哈希不会抛异常，只返回 false", () => {
    assert.equal(verifyPassword("x", "garbage"), false);
    assert.equal(verifyPassword("x", "scrypt$1$2$3$zz$zz"), false);
  });

  it("AES-256-GCM 加解密往返一致，且每次密文不同", () => {
    const key = Buffer.alloc(32, 7);
    const a = encryptSecret("SECRET-VALUE", key);
    const b = encryptSecret("SECRET-VALUE", key);
    assert.notEqual(a.enc, b.enc);
    assert.equal(decryptSecret(a.enc, a.iv, key), "SECRET-VALUE");
    assert.equal(decryptSecret(b.enc, b.iv, key), "SECRET-VALUE");
  });

  it("密文被篡改时解密失败", () => {
    const key = Buffer.alloc(32, 9);
    const { enc, iv } = encryptSecret("hello", key);
    const buf = Buffer.from(enc, "base64");
    buf[0] ^= 0xff;
    assert.throws(() => decryptSecret(buf.toString("base64"), iv, key));
  });

  it("掩码只保留尾部", () => {
    assert.equal(maskSecret("ABCDEFGH"), "****EFGH");
    assert.equal(maskSecret("ab"), "****");
  });
});
