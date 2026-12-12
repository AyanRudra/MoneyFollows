// The Money Follows mark: a chrome-gold dollar sign on a rich black tile. scripts/icons.mjs draws it
// (gradients, bevel, shadow) and renders mark.png alongside the app icons, so the mark in the app is
// the same picture as the icon on the home screen.

export function BrandMark({ size = 28, className = '' }: { size?: number; className?: string }) {
  return <img src="/icons/mark.png" width={size} height={size} alt="" aria-hidden draggable={false} className={`select-none ${className}`} />;
}
