/** An imported SVG file is its URL (Vite). */
declare module '*.svg' {
  const url: string;
  export default url;
}
