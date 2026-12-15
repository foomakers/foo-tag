export const useRouter = () => ({ push: () => {}, replace: () => {}, back: () => {} })
export const usePathname = () => '/docs'
export const useSearchParams = () => new URLSearchParams()
export const notFound = (): never => {
  throw new Error('notFound')
}
