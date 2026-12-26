type LogoProps = {
  className?: string;
  title?: string;
};

function imageProps(title?: string) {
  return title ? { alt: title } : { alt: '', 'aria-hidden': true as const };
}

export function ArcopsMark({ className, title }: LogoProps) {
  return (
    <img src="/arcops-icon.png" className={className} draggable={false} {...imageProps(title)} />
  );
}

export function ArcopsWordmark({ className, title = 'Arcops' }: LogoProps) {
  return (
    <img src="/arcops-logo.png" className={className} draggable={false} {...imageProps(title)} />
  );
}
