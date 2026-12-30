import logoMarkUrl from '@/assets/logo-mark.png';

// Breve Music's flat white "b" + acid-lime dot mark from the brand board.
export function LogoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <img
      src={logoMarkUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className}
      style={{ width: size, height: size, objectFit: 'contain', display: 'inline-block' }}
    />
  );
}
