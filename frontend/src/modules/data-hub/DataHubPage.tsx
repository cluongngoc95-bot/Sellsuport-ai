import { UnifiedFileSelector } from './UnifiedFileSelector';
import { ColumnMappingPreview } from './ColumnMappingPreview';

export function DataHubPage() {
  return (
    <div className="datahub-grid text-slate-100">
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-0.5">
        <UnifiedFileSelector />
      </div>
      <div className="datahub-preview-col flex min-h-0 flex-col">
        <ColumnMappingPreview />
      </div>
    </div>
  );
}
