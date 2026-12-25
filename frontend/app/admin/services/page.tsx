import { access, INSTALLATION } from '@/lib/access'
import AdminServicesPage from './console'

export default async function Page() {
  await access.page('services', INSTALLATION)
  return <AdminServicesPage />
}
