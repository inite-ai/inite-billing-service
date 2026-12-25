import { access, INSTALLATION } from '@/lib/access'
import AdminOutreachPage from './console'

export default async function Page() {
  await access.page('outreach', INSTALLATION)
  return <AdminOutreachPage />
}
