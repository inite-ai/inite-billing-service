import { access, INSTALLATION } from '@/lib/access'
import AdminAffiliatesPage from './console'

export default async function Page() {
  await access.page('affiliates', INSTALLATION)
  return <AdminAffiliatesPage />
}
