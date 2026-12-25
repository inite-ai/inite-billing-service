import { access, INSTALLATION } from '@/lib/access'
import AdminEntitlementsPage from './console'

export default async function Page() {
  await access.page('entitlements', INSTALLATION)
  return <AdminEntitlementsPage />
}
