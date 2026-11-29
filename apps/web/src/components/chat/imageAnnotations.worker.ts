import {
  ANNOTATION_COLOR,
  ANNOTATION_OUTLINE,
  annotationGeometry,
  type ImageAnnotation,
} from "./imageAnnotations";

self.onmessage = async ({
  data,
}: MessageEvent<{
  bitmap: ImageBitmap;
  annotations: readonly ImageAnnotation[];
}>) => {
  const { bitmap, annotations } = data;
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    try {
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Unable to prepare the edited image.");
      context.drawImage(bitmap, 0, 0);
      for (const annotation of annotations) {
        const { shaft, head, label } = annotationGeometry(annotation, canvas);
        context.fillStyle = ANNOTATION_COLOR;
        context.strokeStyle = ANNOTATION_COLOR;
        context.lineWidth = annotation.width;
        context.lineCap = "round";
        context.lineJoin = "round";
        if (annotation.tool !== "number") {
          context.stroke(new Path2D(shaft));
          // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill accepts a path.
          if (head) context.fill(new Path2D(head));
        }
        if (annotation.number !== undefined) {
          const text = String(annotation.number);
          context.font = `${annotation.fontWeight} ${annotation.fontSize}px sans-serif`;
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.strokeStyle = ANNOTATION_OUTLINE;
          context.lineWidth = annotation.fontSize / 10;
          context.strokeText(text, label.x, label.y);
          context.fillText(text, label.x, label.y);
        }
      }
      const image = await canvas.convertToBlob({ type: "image/png" });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated worker response to its owner.
      self.postMessage({ image });
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated worker response to its owner.
    self.postMessage({ error: true });
  } finally {
    bitmap.close();
  }
};
