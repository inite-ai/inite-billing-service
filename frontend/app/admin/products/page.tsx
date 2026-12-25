import { access, INSTALLATION } from '@/lib/access'
import AdminProductsPage from './console'

export default async function Page() {
  await access.page('products', INSTALLATION)
  return <AdminProductsPage />
}
