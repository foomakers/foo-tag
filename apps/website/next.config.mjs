import { createMDX } from 'fumadocs-mdx/next'

const withMDX = createMDX()

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@learnn/brand'],
  output: 'export',
  trailingSlash: true,
  images: { unoptimized: true },
}

export default withMDX(nextConfig)
