/** 放大镜与金色焦点代表定位关键归因线索。 */
export function LogoIcon({
  className,
  size = 24,
}: {
  className?: string;
  size?: number;
}) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- 静态品牌 SVG 无需图片优化
    <img
      src="/logo.svg"
      width={size}
      height={size}
      className={className}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}
