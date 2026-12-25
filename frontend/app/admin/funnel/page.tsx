import { access, INSTALLATION } from '@/lib/access'
import AdminFunnelPage from './console'

export default async function Page() {
  await access.page('funnel', INSTALLATION)
  return <AdminFunnelPage />
}
