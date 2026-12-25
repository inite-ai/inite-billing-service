import { access, INSTALLATION } from '@/lib/access'
import AdminMeteringPage from './console'

export default async function Page() {
  await access.page('metering', INSTALLATION)
  return <AdminMeteringPage />
}
