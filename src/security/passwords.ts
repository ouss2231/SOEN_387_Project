// Creates salted scrypt password hashes and verifies passwords without storing them as plain text.

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { PasswordHasher } from "../domain/auth";

const options = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, options, (error, key) => error ? reject(error) : resolve(key));
  });
}

export class ScryptPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await derive(password, salt);
    return `scrypt$131072$8$1$${salt.toString("hex")}$${key.toString("hex")}`;
  }

  async verify(password: string, encoded: string): Promise<boolean> {
    const match = /^scrypt\$131072\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(encoded);
    if (!match) return false;
    const actual = await derive(password, Buffer.from(match[1], "hex"));
    return timingSafeEqual(actual, Buffer.from(match[2], "hex"));
  }
}
