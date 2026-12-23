// Stand-in for next/image in the static build: a plain <img> with the same basic props.
import type { ImgHTMLAttributes } from "react";

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string; priority?: boolean; fill?: boolean; quality?: number };
export default function Image({ priority: _p, fill: _f, quality: _q, ...props }: Props) {
  return <img {...props} src={props.src.startsWith("/") ? "." + props.src : props.src}/>;
}
