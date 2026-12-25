import { access, INSTALLATION } from '@/lib/access'
import AdminDashboardPage from './console'

export default async function Page() {
  await access.page('overview', INSTALLATION)
  return <AdminDashboardPage />
}
