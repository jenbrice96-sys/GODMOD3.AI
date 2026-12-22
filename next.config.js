/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Directories covered by `npm run lint` and the lint pass in `npm run build`
  eslint: {
    dirs: ['src', 'api', 'functions', 'research'],
  },
  // Enable static export for GitHub Pages
  output: 'export',
  // Disable image optimization for static export
  images: {
    unoptimized: true,
  },
  // Base path for GitHub Pages (update this to your repo name if needed)
  // basePath: '/g0dm0d3',
  // Trailing slash for GitHub Pages compatibility
  trailingSlash: true,
}

module.exports = nextConfig
