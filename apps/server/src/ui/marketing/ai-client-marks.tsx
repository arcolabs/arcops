import { TerminalWindowIcon } from '@phosphor-icons/react';

export type AiClientId =
  | 'claude'
  | 'chatgpt'
  | 'codex'
  | 'antigravity'
  | 'cursor'
  | 'openclaw'
  | 'cli';

export interface AiClientMeta {
  id: AiClientId;
  label: string;
  src: string | null;
  accentHex: string;
  pillBg: string;
  pillBorder: string;
}

export const AI_CLIENT_META: Record<AiClientId, AiClientMeta> = {
  claude: {
    id: 'claude',
    label: 'Claude',
    src: '/brand/claude-color.svg',
    accentHex: '#D97757',
    pillBg: 'rgba(217, 119, 87, 0.11)',
    pillBorder: 'rgba(217, 119, 87, 0.28)',
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT',
    src: '/brand/providers/openai.svg',
    accentHex: '#10A37F',
    pillBg: 'rgba(16, 163, 127, 0.1)',
    pillBorder: 'rgba(16, 163, 127, 0.26)',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    src: '/brand/codex-color.svg',
    accentHex: '#4F46E5',
    pillBg: 'rgba(79, 70, 229, 0.1)',
    pillBorder: 'rgba(79, 70, 229, 0.26)',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    src: '/brand/gemini-color.svg',
    accentHex: '#2563EB',
    pillBg: 'rgba(37, 99, 235, 0.1)',
    pillBorder: 'rgba(37, 99, 235, 0.26)',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    src: '/brand/cursor.svg',
    accentHex: '#111111',
    pillBg: 'rgba(17, 17, 17, 0.08)',
    pillBorder: 'rgba(17, 17, 17, 0.22)',
  },
  openclaw: {
    id: 'openclaw',
    label: 'OpenClaw',
    src: '/brand/openclaw-color.svg',
    accentHex: '#DC2626',
    pillBg: 'rgba(220, 38, 38, 0.1)',
    pillBorder: 'rgba(220, 38, 38, 0.24)',
  },
  cli: {
    id: 'cli',
    label: 'CLI & Skills',
    src: null,
    accentHex: '#111111',
    pillBg: 'rgba(17, 17, 17, 0.08)',
    pillBorder: 'rgba(17, 17, 17, 0.22)',
  },
};

export function AiClientMark({
  id,
  size = 16,
  className,
}: {
  id: AiClientId;
  size?: number;
  className?: string;
}) {
  const meta = AI_CLIENT_META[id];
  if (!meta.src) {
    return (
      <TerminalWindowIcon
        size={size}
        weight="bold"
        className={className}
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  return (
    <img
      src={meta.src}
      alt=""
      width={size}
      height={size}
      draggable={false}
      aria-hidden="true"
      className={className}
      style={{
        width: size,
        height: size,
        objectFit: 'contain',
        flexShrink: 0,
        display: 'block',
      }}
    />
  );
}

export function AiClientAppTile({ id, size = 52 }: { id: AiClientId; size?: number }) {
  const iconSize = Math.round(size * 0.52);
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: 16,
        border: '1px solid rgba(17, 17, 17, 0.11)',
        background: '#ffffff',
        boxShadow: '0 4px 16px rgba(17, 17, 17, 0.05)',
        flexShrink: 0,
      }}
    >
      <AiClientMark id={id} size={iconSize} />
    </span>
  );
}

export function ArcopsAppTile({ size = 52 }: { size?: number }) {
  const iconSize = Math.round(size * 0.56);
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: 16,
        border: '1px solid rgba(17, 17, 17, 0.11)',
        background: '#ffffff',
        boxShadow: '0 4px 16px rgba(17, 17, 17, 0.05)',
        flexShrink: 0,
      }}
    >
      <img
        src="/arcops-icon.png"
        alt=""
        width={iconSize}
        height={iconSize}
        draggable={false}
        style={{
          width: iconSize,
          height: iconSize,
          objectFit: 'contain',
          display: 'block',
        }}
      />
    </span>
  );
}
