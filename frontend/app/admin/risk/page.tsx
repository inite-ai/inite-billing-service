import { access, INSTALLATION } from '@/lib/access'
import AdminRiskPage from './console'

export default async function Page() {
  await access.page('risk', INSTALLATION)
  return <AdminRiskPage />
}
