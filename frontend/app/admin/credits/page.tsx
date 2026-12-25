import { access, INSTALLATION } from '@/lib/access'
import AdminCreditsPage from './console'

export default async function Page() {
  await access.page('credits', INSTALLATION)
  return <AdminCreditsPage />
}
