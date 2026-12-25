import { access, INSTALLATION } from '@/lib/access'
import AdminPricesPage from './console'

export default async function Page() {
  await access.page('prices', INSTALLATION)
  return <AdminPricesPage />
}
