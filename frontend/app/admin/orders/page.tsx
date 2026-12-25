import { access, INSTALLATION } from '@/lib/access'
import AdminOrdersPage from './console'

export default async function Page() {
  await access.page('orders', INSTALLATION)
  return <AdminOrdersPage />
}
