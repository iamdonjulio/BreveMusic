import markSvg from '@/assets/logo-mark.svg?raw';

// Breve's geometric mark (‖○‖), recoloured to currentColor so it follows the text colour it sits in.
const markup = markSvg.replace(/width="\d+" height="\d+"/, 'width="100%" height="100%"');

export function LogoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={className}
      style={{ display: 'inline-flex', width: size, height: (size * 20) / 32 }}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}
