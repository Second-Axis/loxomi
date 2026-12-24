import SwiftUI

/// Keeps the reader's place in a scrolling page when the text around it moves: when the phone turns, opens or closes, every
/// row wraps again, and when something new comes in above, every row moves down. Rows report where they are, and the row in
/// the middle of the screen is put back where it was.
@MainActor
final class ScrollPlace {
    /// One row as the scroll view shows it.
    struct Row: Equatable {
        var top: CGFloat = 0, height: CGFloat = 0, view: CGSize = .zero
        init(top: CGFloat, height: CGFloat, view: CGSize) { (self.top, self.height, self.view) = (top, height, view) }
        nonisolated init(_ row: GeometryProxy) {
            guard let seen = row.bounds(of: .scrollView(axis: .vertical)) else { return }
            (top, height, view) = (-seen.minY, row.size.height, seen.size)
        }
        /// Where scrollTo puts this row back: the same share of the row and of the view meet, 0 at the top of both.
        var share: CGFloat { abs(view.height - height) < 1 ? 0 : min(1, max(0, top / (view.height - height))) }
        var isInTheMiddle: Bool { top <= view.height / 2 && top + height > view.height / 2 }
    }

    struct Screen: Equatable {
        var width: CGFloat, atTop: Bool
        nonisolated init(_ g: ScrollGeometry) {
            width = g.containerSize.width
            atTop = g.contentOffset.y + g.contentInsets.top <= 8
        }
    }

    private(set) var spot: (row: String, share: CGFloat)?
    private(set) var atTop = true
    private var width: CGFloat = 0
    private var settling: Task<Void, Never>?

    func saw(_ id: String, _ row: Row) {
        // The first look at a new width comes after the rows have moved. Only the place from before counts.
        guard settling == nil, width == 0 || row.view.width == width, row.isInTheMiddle else { return }
        spot = (id, row.share)
    }

    func changed(_ new: Screen, _ proxy: ScrollViewProxy) {
        let turned = width != 0 && new.width != width
        width = new.width
        if turned { hold(proxy) } else if settling == nil { atTop = new.atTop }
    }

    /// Rows came in. At the top of the page the reader wants to see them. Further down, the place stays.
    func came(_ new: [String], before old: [String], _ proxy: ScrollViewProxy) {
        guard !atTop, let spot, let now = new.firstIndex(of: spot.row), let then = old.firstIndex(of: spot.row), now != then else { return }
        hold(proxy)
    }

    /// Goes back to the place. Rows off screen have guessed heights until they are drawn, so one try can land beside it.
    func hold(_ proxy: ScrollViewProxy) {
        guard spot != nil, !atTop else { return }
        settling?.cancel()
        settling = Task { [weak self] in
            for _ in 0..<6 {
                if let spot = self?.spot { proxy.scrollTo(spot.row, anchor: UnitPoint(x: 0.5, y: spot.share)) }
                try? await Task.sleep(for: .milliseconds(60))
                if Task.isCancelled { return }
            }
            self?.settling = nil
        }
    }
}

extension View {
    /// A row whose place counts, with the id that scrollTo knows it by.
    func placed(_ id: String, in place: ScrollPlace) -> some View {
        onGeometryChange(for: ScrollPlace.Row.self) { ScrollPlace.Row($0) } action: { place.saw(id, $0) }.id(id)
    }
}
