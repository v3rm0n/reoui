import { ScanLine } from 'lucide-react';

export function Brand({href, compact = false}: {href?: string; compact?: boolean}) {
  const content = (
    <>
      <span className="brand-mark" aria-hidden="true">
        <ScanLine size={compact ? 18 : 22} />
      </span>
      <span className="brand-wordmark">
        reo<span className="brand-ui">ui</span>
      </span>
    </>
  );

  if (href) {
    return (
      <a className={`brand ${compact ? 'brand-compact' : ''}`} href={href}>
        {content}
      </a>
    );
  }

  return <div className={`brand ${compact ? 'brand-compact' : ''}`}>{content}</div>;
}
