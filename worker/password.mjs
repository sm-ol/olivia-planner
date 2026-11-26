import {scryptAsync} from '@noble/hashes/scrypt.js';
import {bytesToHex, hexToBytes} from '@noble/hashes/utils.js';

const options = {N: 16384, r: 8, p: 5, dkLen: 32, maxmem: 32 * 1024 * 1024};

export async function hashPassword(password, salt = crypto.getRandomValues(new Uint8Array(16))) {
    const hash = await scryptAsync(password, salt, options);
    return `scrypt:16384:8:5:${bytesToHex(salt)}:${bytesToHex(hash)}`;
}

export async function verifyPassword(password, encoded) {
    const parts = encoded.split(':');
    if (parts.length !== 6 || parts.slice(0, 4).join(':') !== 'scrypt:16384:8:5') return false;
    const calculated = await hashPassword(password, hexToBytes(parts[4]));
    let difference = calculated.length ^ encoded.length;
    for (let i = 0; i < calculated.length; i++) difference |= calculated.charCodeAt(i) ^ encoded.charCodeAt(i);
    return difference === 0;
}
