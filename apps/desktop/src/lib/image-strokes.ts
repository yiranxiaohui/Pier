/** A freehand mark on the screenshot, in its pixels. */
export interface Stroke {
	points: Array<{ x: number; y: number }>;
	width: number;
}

export function drawStrokes(context: CanvasRenderingContext2D, strokes: readonly Stroke[]) {
	context.lineCap = "round";
	context.lineJoin = "round";
	for (const stroke of strokes) {
		const [first, ...rest] = stroke.points;
		if (!first) continue;
		context.lineWidth = stroke.width;
		context.beginPath();
		context.moveTo(first.x, first.y);
		if (!rest.length) context.lineTo(first.x + 0.01, first.y);
		for (const p of rest) context.lineTo(p.x, p.y);
		context.stroke();
	}
}
