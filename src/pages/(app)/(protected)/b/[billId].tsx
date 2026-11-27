import { useParams } from 'react-router-dom'
import { RecordScope, useQuery } from 'deepspace'
import { billRoomSchemas } from '../../../../schemas/bill-schemas'
import { billScopeId, isBillId } from '../../../../lib/bill-ids'
import type { Item } from '../../../../lib/bill-types'

export default function BillPage() {
  const { billId } = useParams()
  if (!isBillId(billId)) return <p className="p-6">Bill not found.</p>
  return (
    <RecordScope roomId={billScopeId(billId)} schemas={billRoomSchemas}>
      <BillView />
    </RecordScope>
  )
}

function BillView() {
  const { records, status } = useQuery<Item>('bill-items', { orderBy: 'position' })
  return (
    <div className="p-6" data-testid="bill-view" data-status={status}>
      <ul>
        {records.map((r) => (
          <li key={r.recordId} data-testid="bill-item">{r.data.name} {r.data.lineTotalCents}</li>
        ))}
      </ul>
    </div>
  )
}
