import Flag from 'react-flagpack';
import 'react-flagpack/dist/style.css';

const FLAG_CODE_OVERRIDES: Record<string, string> = {
  GB: 'GB-UKM',
};

export function CountryFlag({
  code,
  size = 's',
}: {
  code: string | null | undefined;
  size?: 's' | 'm' | 'l';
}) {
  const normalized = code?.trim().toUpperCase();
  if (!normalized || !/^[A-Z]{2}$/.test(normalized)) {
    return (
      <span className="country-flag-fallback" aria-hidden="true">
        🌐
      </span>
    );
  }
  return (
    <span className="country-flag" aria-hidden="true">
      <Flag
        code={FLAG_CODE_OVERRIDES[normalized] || normalized}
        size={size}
        hasBorder={false}
        hasBorderRadius
        gradient="real-linear"
      />
    </span>
  );
}
