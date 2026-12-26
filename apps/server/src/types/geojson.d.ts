// Ambient module for the bundled map asset: lets TS skip inferring a giant
// literal type from the 240KB GeoJSON (which made typecheck take minutes).
declare module '*.geo.json' {
  const value: unknown;
  export default value;
}
