export type MultipartField =
  | {
      name: string;
      value: string;
    }
  | {
      name: string;
      filename: string;
      contentType: string;
      data: Uint8Array;
    };

export interface BuiltMultipartPayload {
  contentType: string;
  body: ArrayBuffer;
}

const textEncoder = new TextEncoder();

function escapeHeaderParam(value: string): string {
  return value.replace(/[\r\n"]/g, "_");
}

/**
 * Obsidian の requestUrl (body: ArrayBuffer) から CORS 回避しつつ送信できる
 * RFC 7578 準拠の multipart/form-data バイナリペイロードを組み立てる。
 */
export function buildMultipartFormData(
  fields: readonly MultipartField[],
  boundary?: string
): BuiltMultipartPayload {
  const actualBoundary =
    boundary ??
    `----OESVoiceBoundary${Date.now().toString(36)}${Math.random()
      .toString(36)
      .slice(2, 10)}`;

  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  const pushBytes = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    totalLength += bytes.byteLength;
  };

  const pushText = (text: string): void => {
    pushBytes(textEncoder.encode(text));
  };

  for (const field of fields) {
    pushText(`--${actualBoundary}\r\n`);
    const safeName = escapeHeaderParam(field.name);

    if ("data" in field) {
      const safeFilename = escapeHeaderParam(field.filename);
      const safeType = field.contentType.replace(/[\r\n]/g, "") || "application/octet-stream";
      pushText(
        `Content-Disposition: form-data; name="${safeName}"; filename="${safeFilename}"\r\n`
      );
      pushText(`Content-Type: ${safeType}\r\n\r\n`);
      pushBytes(field.data);
      pushText("\r\n");
    } else {
      pushText(`Content-Disposition: form-data; name="${safeName}"\r\n\r\n`);
      pushText(field.value);
      pushText("\r\n");
    }
  }

  pushText(`--${actualBoundary}--\r\n`);

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    contentType: `multipart/form-data; boundary=${actualBoundary}`,
    body: merged.buffer,
  };
}

/**
 * 大きな音声バッファでもコールスタック溢れを起こさずに Base64 変換する（Node/ブラウザ両対応）。
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    let chunkStr = "";
    for (let j = 0; j < slice.length; j++) {
      chunkStr += String.fromCharCode(slice[j]!);
    }
    binary += chunkStr;
  }
  return btoa(binary);
}
