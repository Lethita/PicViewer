// Generates WebP thumbnails off the main thread.
//
// The requested width is treated as an upper bound: small source images are
// never upscaled, which used to inflate both the IndexedDB cache and the
// decode cost for image folders full of small files.

self.onmessage = async ({ data }) => {
  const { id, file, width } = data;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const natural = { width: bitmap.width, height: bitmap.height };
    const scale = Math.min(1, width / bitmap.width);
    const outputWidth = Math.max(1, Math.round(bitmap.width * scale));
    const outputHeight = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = new OffscreenCanvas(outputWidth, outputHeight);
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, outputWidth, outputHeight);
    bitmap.close();

    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
    self.postMessage({ id, blob, ...natural });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
