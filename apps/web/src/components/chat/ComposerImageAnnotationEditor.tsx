import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useGT } from "gt-react";
import { ArrowUp10, Brush, ListOrdered, MoveUp, Undo } from "lucide-react";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { Button } from "../ui/button";
import {
  ANNOTATION_COLOR,
  ANNOTATION_OUTLINE,
  annotationGeometry,
  annotationLength,
  constrainArrow,
  extendAnnotation,
  nextAnnotationNumber,
  type AnnotationTool,
  type ImageAnnotation,
} from "./imageAnnotations";
import AnnotationWorker from "./imageAnnotations.worker?worker";

async function exportImage(image: HTMLImageElement, annotations: readonly ImageAnnotation[]) {
  const bitmap = await createImageBitmap(image);
  try {
    const worker = new AnnotationWorker();
    try {
      return await new Promise<Blob>((resolve, reject) => {
        worker.onmessage = ({ data }: MessageEvent<{ image?: Blob }>) => {
          if (data.image) resolve(data.image);
          else reject(new Error("Image encoding failed."));
        };
        worker.onerror = reject;
        worker.onmessageerror = reject;
        worker.postMessage({ bitmap, annotations }, [bitmap]);
      });
    } finally {
      worker.terminate();
    }
  } finally {
    bitmap.close();
  }
}

export function ComposerImageAnnotationEditor({
  file,
  onApply,
  onCancel,
}: {
  file: File;
  onApply: (file: File) => boolean;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const [tool, setTool] = useState<AnnotationTool>("brush");
  const [annotations, setAnnotations] = useState<ImageAnnotation[]>([]);
  const [preview, setPreview] = useState<ImageAnnotation | null>(null);
  const [size, setSize] = useState(3);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const image = useRef<HTMLImageElement>(null);
  const nextAnnotationId = useRef(0);
  const gesture = useRef<{ pointerId: number; annotation: ImageAnnotation } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the image DOM node bound to the full-resolution file and release its object URL on unmount.
  useEffect(() => {
    const element = image.current;
    if (!element) return;
    const url = URL.createObjectURL(file);
    element.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const tools = [
    ["brush", gt("Draw with brush"), Brush],
    ["arrow", gt("Draw arrows"), MoveUp],
    ["numbered-arrow", gt("Draw numbered arrows"), ArrowUp10],
    ["number", gt("Draw numbers"), ListOrdered],
  ] as const;

  const point = (event: { clientX: number; clientY: number }, bounds: DOMRect) => ({
    x: Math.max(
      0,
      Math.min(dimensions.width, ((event.clientX - bounds.left) * dimensions.width) / bounds.width),
    ),
    y: Math.max(
      0,
      Math.min(
        dimensions.height,
        ((event.clientY - bounds.top) * dimensions.height) / bounds.height,
      ),
    ),
  });

  const undo = () => {
    gesture.current = null;
    setPreview(null);
    setAnnotations((current) => current.slice(0, -1));
  };

  const advance = (event: PointerEvent<SVGSVGElement>, final: boolean) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const coalesced = final ? [] : (event.nativeEvent.getCoalescedEvents?.() ?? []);
    current.annotation = extendAnnotation(
      current.annotation,
      (coalesced.length ? coalesced : [event]).map((sample) => point(sample, bounds)),
      final ? 0 : (0.75 * dimensions.width) / bounds.width,
    );
    const annotation = constrainArrow(current.annotation, event.shiftKey);
    if (final) {
      gesture.current = null;
      setPreview(null);
      if (annotation.tool === "brush" || annotationLength(annotation) >= annotation.width) {
        setAnnotations((values) => [...values, annotation]);
      }
    } else {
      setPreview(annotation);
    }
  };

  const apply = async () => {
    const element = image.current;
    if (!element || busy || annotations.length === 0) return;
    setBusy(true);
    setError("");
    const png = await exportImage(element, annotations).catch(() => null);
    setBusy(false);
    if (!png) {
      setError(gt("Could not save the edited image."));
    } else if (png.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      setError(gt("The edited image exceeds the attachment size limit."));
    } else if (
      !onApply(new File([png], file.name.replace(/\.[^.]+$/, "") + ".png", { type: "image/png" }))
    ) {
      setError(gt("This attachment is no longer in the draft."));
    }
  };

  return (
    <div className="flex max-w-full flex-col items-center gap-2">
      <div className="flex flex-wrap items-center justify-center gap-1 rounded-lg bg-background p-1 text-foreground">
        {tools.map(([value, label, Icon]) => (
          <Button
            key={value}
            size="icon-sm"
            variant={tool === value ? "secondary" : "ghost"}
            aria-label={label}
            aria-pressed={tool === value}
            title={label}
            disabled={busy}
            onClick={() => setTool(value)}
          >
            <Icon aria-hidden />
          </Button>
        ))}
        <label className="mx-2 flex items-center gap-1 text-xs">
          {gt("Thickness")}
          <input
            type="range"
            min={1}
            max={10}
            value={size}
            disabled={busy}
            onChange={(event) => setSize(Number(event.currentTarget.value))}
            className="w-16"
          />
        </label>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Undo annotation")}
          title={gt("Undo annotation")}
          disabled={busy || annotations.length === 0}
          onClick={undo}
        >
          <Undo aria-hidden />
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {gt("Cancel")}
        </Button>
        <Button size="sm" disabled={busy || annotations.length === 0} onClick={() => void apply()}>
          {busy ? gt("Saving image…") : gt("Apply annotations")}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="rounded bg-background px-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="relative">
        <img
          ref={image}
          alt={file.name}
          draggable={false}
          className="block max-h-[calc(var(--media-height)-3rem)] max-w-[var(--media-width)] rounded-lg"
          onLoad={(event) =>
            setDimensions({
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            })
          }
          onError={() => setError(gt("This image could not be loaded."))}
        />
        {dimensions.width > 0 ? (
          <svg
            className="absolute inset-0 size-full touch-none cursor-crosshair"
            aria-hidden
            viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
            onPointerDown={(event) => {
              if (event.button !== 0 || busy || gesture.current) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              const start = point(event, bounds);
              const scale = dimensions.width / bounds.width;
              const annotation: ImageAnnotation = {
                id: ++nextAnnotationId.current,
                tool,
                start,
                end: start,
                points: [start],
                width: size * scale,
                fontSize: (18 + 2 * size) * scale,
                fontWeight: Math.min(900, 400 + 50 * size),
                ...(tool === "number" || tool === "numbered-arrow"
                  ? { number: nextAnnotationNumber(annotations) }
                  : {}),
              };
              if (tool === "number") setAnnotations((current) => [...current, annotation]);
              else {
                gesture.current = { pointerId: event.pointerId, annotation };
                event.currentTarget.setPointerCapture(event.pointerId);
                setPreview(annotation);
              }
            }}
            onPointerMove={(event) => advance(event, false)}
            onPointerUp={(event) => advance(event, true)}
            onLostPointerCapture={() => {
              gesture.current = null;
              setPreview(null);
            }}
          >
            {(preview ? [...annotations, preview] : annotations).map((annotation) => {
              const { shaft, head, label } = annotationGeometry(annotation, dimensions);
              return (
                <g
                  key={annotation.id}
                  fill={ANNOTATION_COLOR}
                  stroke={ANNOTATION_COLOR}
                  strokeWidth={annotation.width}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  {annotation.tool !== "number" ? (
                    <>
                      <path d={shaft} fill="none" />
                      {head ? <path d={head} stroke="none" /> : null}
                    </>
                  ) : null}
                  {annotation.number !== undefined ? (
                    <text
                      x={label.x}
                      y={label.y}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontFamily="sans-serif"
                      fontSize={annotation.fontSize}
                      fontWeight={annotation.fontWeight}
                      stroke={ANNOTATION_OUTLINE}
                      strokeWidth={annotation.fontSize / 10}
                      paintOrder="stroke"
                    >
                      {annotation.number}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        ) : null}
      </div>
    </div>
  );
}
