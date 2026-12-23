/** Images are transient inputs, never paths for a host to open. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 4;

export interface ImageAttachment {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  data: string;
}

export function imageAttachment(bytes: Buffer): ImageAttachment {
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("Image exceeds 5 MiB.");
  let mediaType: ImageAttachment["mediaType"];
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) mediaType = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mediaType = "image/jpeg";
  else if (["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) mediaType = "image/gif";
  else if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    mediaType = "image/webp";
  else throw new Error("Choose a PNG, JPEG, GIF or WebP image.");
  return { mediaType, data: bytes.toString("base64") };
}

/** Validate untrusted JSON before it can enter a stream's in-memory queue.
 * Rebuild the objects so extra fields, including any client path, are dropped. */
export function parseImages(value: unknown): ImageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) throw new Error("Attach up to four images.");
  return value.map((item) => {
    if (typeof item?.data !== "string" || item.data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3))
      throw new Error("Invalid or oversized image.");
    const image = imageAttachment(Buffer.from(item.data, "base64"));
    if (image.mediaType !== item.mediaType || image.data !== item.data) throw new Error("Invalid image encoding.");
    return image;
  });
}
