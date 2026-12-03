import { loadingMarkup } from '../../ui/loading.ts';
import { HtmlFragment } from '../html-fragment';

export function QuickViewLoading({ label }: { label: string }) {
  return <div className="instrument-quick-view-loading">
    <HtmlFragment markup={loadingMarkup(label)} />
    <div className="instrument-quick-view-skeleton" aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => <div key={index}>
        <span className="loading-shimmer" />
        <span className="loading-shimmer" />
      </div>)}
    </div>
  </div>;
}
