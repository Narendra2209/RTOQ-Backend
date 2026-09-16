/**
 * The backend is API-only: the page itself is the React app in ../frontend, which this
 * server also hands out (app/[[...path]]/route.js) once `npm run build` has written
 * frontend/dist.
 */
const nextConfig = {
  // pdfjs-dist loads its own worker at runtime; leave it in node_modules, unbundled.
  serverExternalPackages: ['pdfjs-dist'],
  // The PDF never leaves this computer, so there is nothing to report.
  poweredByHeader: false,
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
