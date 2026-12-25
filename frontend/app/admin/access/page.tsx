import { access, INSTALLATION } from '@/lib/access'
import AdminAccessPage from './console'

export default async function Page() {
  await access.page('access', INSTALLATION)
  return <AdminAccessPage />
}
