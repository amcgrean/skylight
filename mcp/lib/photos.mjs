// Scan photos are stored at up to 2048px; Claude reads images best at up to 1568px on the
// long side, so they are shrunk on the way out. sharp loads lazily: only get_scan_photos needs it.

export const CLAUDE_MAX_EDGE = 1568;

let sharpModule;
export async function resizeForClaude(bytes) {
  sharpModule ??= (await import('sharp')).default;
  return sharpModule(bytes)
    .rotate() // honour EXIF orientation
    .resize({ width: CLAUDE_MAX_EDGE, height: CLAUDE_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();
}
