import { access, INSTALLATION } from '@/lib/access'
import AdminCustomersPage from './console'

export default async function Page() {
  await access.page('customers', INSTALLATION)
  return <AdminCustomersPage />
}
