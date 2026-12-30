// Pure JavaScript DES / 3DES fallback. Electron ships BoringSSL, whose Node
// crypto provider does not expose DES or DES-EDE3 cipher names. Some Legado
// sources still use the legacy Java DES helpers, so support ECB/CBC here.
const PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18,
  10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22,
  14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10,
  23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48,
  44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13,
  12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23,
  24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
  2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];
const S = [
  [
    [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7],
    [0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8],
    [4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0],
    [15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  ],
  [
    [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10],
    [3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5],
    [0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15],
    [13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  ],
  [
    [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8],
    [13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1],
    [13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7],
    [1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  ],
  [
    [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15],
    [13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9],
    [10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4],
    [3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  ],
  [
    [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9],
    [14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6],
    [4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14],
    [11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  ],
  [
    [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11],
    [10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8],
    [9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6],
    [4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  ],
  [
    [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1],
    [13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6],
    [1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2],
    [6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  ],
  [
    [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7],
    [1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2],
    [7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8],
    [2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
  ],
];

function permute(value, table, inputBits) {
  let out = 0n;
  for (const position of table) {
    out = (out << 1n) | ((value >> BigInt(inputBits - position)) & 1n);
  }
  return out;
}

function rotateLeft28(value, count) {
  const mask = 0x0fffffffn;
  return ((value << BigInt(count)) | (value >> BigInt(28 - count))) & mask;
}

function subkeys(keyBytes) {
  const key = BigInt(`0x${Buffer.from(keyBytes).toString('hex')}`);
  let cd = permute(key, PC1, 64);
  let c = cd >> 28n;
  let d = cd & 0x0fffffffn;
  const out = [];
  for (const shift of SHIFTS) {
    c = rotateLeft28(c, shift);
    d = rotateLeft28(d, shift);
    out.push(permute((c << 28n) | d, PC2, 56));
  }
  return out;
}

function feistel(right, subkey) {
  const mixed = permute(right, E, 32) ^ subkey;
  let sOut = 0n;
  for (let i = 0; i < 8; i++) {
    const six = Number((mixed >> BigInt((7 - i) * 6)) & 0x3fn);
    const row = ((six & 0x20) >> 4) | (six & 1);
    const col = (six >> 1) & 0x0f;
    sOut = (sOut << 4n) | BigInt(S[i][row][col]);
  }
  return permute(sOut, P, 32);
}

function blockCrypt(block, keyBytes, decrypt) {
  const keys = subkeys(keyBytes);
  if (decrypt) keys.reverse();
  const ip = permute(block, IP, 64);
  let left = ip >> 32n;
  let right = ip & 0xffffffffn;
  for (const key of keys) {
    const next = left ^ feistel(right, key);
    left = right;
    right = next;
  }
  return permute((right << 32n) | left, FP, 64);
}

function tripleCrypt(block, key24, decrypt) {
  const k1 = key24.subarray(0, 8);
  const k2 = key24.subarray(8, 16);
  const k3 = key24.subarray(16, 24);
  if (!decrypt) return blockCrypt(blockCrypt(blockCrypt(block, k1, false), k2, true), k3, false);
  return blockCrypt(blockCrypt(blockCrypt(block, k3, true), k2, false), k1, true);
}

function toBlock(buffer, offset) {
  return BigInt(`0x${buffer.subarray(offset, offset + 8).toString('hex')}`);
}

function fromBlock(value) {
  return Buffer.from(value.toString(16).padStart(16, '0'), 'hex');
}

export function desFallback({ key, iv, mode, decrypt, input, padding }) {
  const modeName = String(mode || 'cbc').toLowerCase();
  if (modeName !== 'ecb' && modeName !== 'cbc') {
    throw new Error(`DES 回退实现仅支持 ECB/CBC，收到 ${modeName}`);
  }
  const padded = padding === 'zeropadding' || padding === 'zero';
  const noPadding = padding === 'nopadding';
  let data = Buffer.from(input);
  if (!decrypt) {
    if (padded) {
      if (data.length % 8 !== 0) data = Buffer.concat([data, Buffer.alloc(8 - (data.length % 8))]);
    } else if (noPadding) {
      if (data.length % 8 !== 0) throw new Error('NoPadding 的输入长度必须是 8 的倍数');
    } else {
      const pad = 8 - (data.length % 8);
      data = Buffer.concat([data, Buffer.alloc(pad, pad)]);
    }
  } else if (!noPadding && !padded && data.length % 8 !== 0) {
    throw new Error('PKCS5 密文长度必须是 8 的倍数');
  }
  if (data.length % 8 !== 0) throw new Error('DES 输入长度必须是 8 的倍数');
  let previous = modeName === 'cbc' ? Buffer.from(iv || Buffer.alloc(8)).subarray(0, 8) : null;
  if (previous && previous.length < 8) previous = Buffer.concat([previous, Buffer.alloc(8 - previous.length)]);
  const output = [];
  for (let offset = 0; offset < data.length; offset += 8) {
    const block = toBlock(data, offset);
    let result;
    if (decrypt) {
      const plain = tripleCrypt(block, key, true);
      const value = previous ? plain ^ toBlock(previous, 0) : plain;
      result = fromBlock(value);
      if (modeName === 'cbc') previous = data.subarray(offset, offset + 8);
    } else {
      const value = previous ? block ^ toBlock(previous, 0) : block;
      result = fromBlock(tripleCrypt(value, key, false));
      if (modeName === 'cbc') previous = result;
    }
    output.push(result);
  }
  let joined = Buffer.concat(output);
  if (decrypt) {
    if (padded) {
      let end = joined.length;
      while (end > 0 && joined[end - 1] === 0) end--;
      joined = joined.subarray(0, end);
    } else if (!noPadding) {
      const pad = joined[joined.length - 1];
      if (!pad || pad > 8 || pad > joined.length) throw new Error('DES 填充无效');
      for (let i = joined.length - pad; i < joined.length; i++) {
        if (joined[i] !== pad) throw new Error('DES 填充无效');
      }
      joined = joined.subarray(0, joined.length - pad);
    }
  }
  return joined;
}
