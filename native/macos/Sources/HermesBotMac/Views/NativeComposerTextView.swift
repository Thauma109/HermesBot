import AppKit
import HermesCore
import SwiftUI
import UniformTypeIdentifiers

/// Native AppKit `NSTextView` chat composer that:
/// 1. Properly respects CJK IME composition (`hasMarkedText()`) before handling Return to send.
/// 2. Supports direct `⌘V` pasting of screenshots/images and file URLs from the clipboard.
/// 3. Auto-grows height smoothly between single-line and scrollable multi-line bounds.
/// 4. Pastes rich text as clean plain text to keep prompts uncluttered.
public struct NativeComposerTextView: NSViewRepresentable {
    @Binding var text: String
    let placeholder: String
    let sendOnEnter: Bool
    let focusTrigger: Int
    let onSubmit: () -> Void
    let onPasteAttachments: ([AttachmentItem]) -> Void
    let onFocusChange: ((Bool) -> Void)?
    @Binding var dynamicHeight: CGFloat

    public init(
        text: Binding<String>,
        placeholder: String,
        sendOnEnter: Bool,
        focusTrigger: Int,
        dynamicHeight: Binding<CGFloat>,
        onFocusChange: ((Bool) -> Void)? = nil,
        onSubmit: @escaping () -> Void,
        onPasteAttachments: @escaping ([AttachmentItem]) -> Void
    ) {
        self._text = text
        self.placeholder = placeholder
        self.sendOnEnter = sendOnEnter
        self.focusTrigger = focusTrigger
        self._dynamicHeight = dynamicHeight
        self.onFocusChange = onFocusChange
        self.onSubmit = onSubmit
        self.onPasteAttachments = onPasteAttachments
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    public func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder

        let textView = ComposerNSTextView()
        textView.delegate = context.coordinator
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.drawsBackground = false
        textView.font = NSFont.systemFont(ofSize: 13.5)
        textView.textColor = NSColor.labelColor
        textView.insertionPointColor = NSColor.controlAccentColor
        textView.textContainerInset = NSSize(width: 2, height: 6)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainer?.lineFragmentPadding = 3

        textView.sendOnEnter = sendOnEnter
        textView.onSubmit = onSubmit
        textView.onPasteAttachments = onPasteAttachments
        textView.onFocusChange = onFocusChange
        textView.string = text

        scrollView.documentView = textView
        context.coordinator.textView = textView
        context.coordinator.lastFocusTrigger = focusTrigger

        DispatchQueue.main.async {
            context.coordinator.recalculateHeight()
        }
        return scrollView
    }

    public func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let textView = scrollView.documentView as? ComposerNSTextView else { return }

        textView.sendOnEnter = sendOnEnter
        textView.onSubmit = onSubmit
        textView.onPasteAttachments = onPasteAttachments
        textView.onFocusChange = onFocusChange

        // Never overwrite while user is actively composing IME marked text
        if !textView.hasMarkedText(), textView.string != text {
            let selectedRanges = textView.selectedRanges
            textView.string = text
            if !text.isEmpty {
                textView.selectedRanges = selectedRanges
            }
            context.coordinator.recalculateHeight()
        }

        if context.coordinator.lastFocusTrigger != focusTrigger {
            context.coordinator.lastFocusTrigger = focusTrigger
            DispatchQueue.main.async {
                textView.window?.makeFirstResponder(textView)
            }
        }
    }

    @MainActor
    public final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: NativeComposerTextView
        weak var textView: ComposerNSTextView?
        var lastFocusTrigger: Int = 0

        init(_ parent: NativeComposerTextView) {
            self.parent = parent
        }

        public func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? ComposerNSTextView else { return }
            let updated = tv.string
            if parent.text != updated {
                parent.text = updated
            }
            recalculateHeight()
        }

        func recalculateHeight() {
            guard let tv = textView,
                  let layoutManager = tv.layoutManager,
                  let textContainer = tv.textContainer else { return }
            layoutManager.ensureLayout(for: textContainer)
            let used = layoutManager.usedRect(for: textContainer)
            let insetHeight = tv.textContainerInset.height * 2
            let rawHeight = ceil(used.height + insetHeight)
            let clamped = min(max(rawHeight, 32), 148)
            if abs(parent.dynamicHeight - clamped) > 0.5 {
                DispatchQueue.main.async {
                    self.parent.dynamicHeight = clamped
                }
            }
        }
    }
}

final class ComposerNSTextView: NSTextView {
    var sendOnEnter: Bool = true
    var onSubmit: (() -> Void)?
    var onPasteAttachments: (([AttachmentItem]) -> Void)?
    var onFocusChange: ((Bool) -> Void)?

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocusChange?(true) }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onFocusChange?(false) }
        return ok
    }

    override func keyDown(with event: NSEvent) {
        let isReturn = event.keyCode == 36 || event.keyCode == 76
        if isReturn {
            // Critical for Chinese/Japanese/Korean IME: never intercept Enter while composing!
            if hasMarkedText() {
                super.keyDown(with: event)
                return
            }
            let flags = event.modifierFlags.intersection([.shift, .command, .option, .control])
            if sendOnEnter {
                if flags.isEmpty {
                    onSubmit?()
                    return
                }
                if flags == .shift {
                    insertNewline(nil)
                    return
                }
            } else if flags == .command {
                onSubmit?()
                return
            }
        }
        super.keyDown(with: event)
    }

    override func paste(_ sender: Any?) {
        let pb = NSPasteboard.general
        let extracted = Self.extractAttachmentsFromPasteboard(pb)
        if !extracted.isEmpty {
            onPasteAttachments?(extracted)
            return
        }
        pasteAsPlainText(sender)
    }

    private static func extractAttachmentsFromPasteboard(_ pb: NSPasteboard) -> [AttachmentItem] {
        // 1. Pasted local file URLs (images or documents copied from Finder)
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           !urls.isEmpty {
            var items: [AttachmentItem] = []
            for url in urls.prefix(8) {
                var isDir: ObjCBool = false
                guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else { continue }
                guard let data = try? Data(contentsOf: url), data.count <= 12 * 1024 * 1024 else { continue }
                let utType = UTType(filenameExtension: url.pathExtension)
                let mime = utType?.preferredMIMEType ?? "application/octet-stream"
                let isImage = utType?.conforms(to: .image) ?? false
                items.append(AttachmentItem(
                    name: HermesValidation.sanitizeDownloadFilename(url.lastPathComponent),
                    mimeType: mime,
                    isImage: isImage,
                    localPath: url.path,
                    byteSize: data.count,
                    base64Data: data.base64EncodedString()
                ))
            }
            if !items.isEmpty { return items }
        }

        // 2. Direct clipboard image (e.g. macOS screenshot ⌃⌘⇧4)
        // Prefer PNG directly if present; otherwise convert TIFF/NSImage to PNG.
        // Only intercept if clipboard has no plain text (or explicitly carries PNG/TIFF image data).
        if let pngData = pb.data(forType: .png), pngData.count <= 12 * 1024 * 1024 {
            let stamp = Int(Date().timeIntervalSince1970)
            return [AttachmentItem(
                name: "screenshot-\(stamp).png",
                mimeType: "image/png",
                isImage: true,
                byteSize: pngData.count,
                base64Data: pngData.base64EncodedString()
            )]
        }
        if pb.string(forType: .string) == nil,
           let tiffData = pb.data(forType: .tiff),
           let rep = NSBitmapImageRep(data: tiffData),
           let pngData = rep.representation(using: .png, properties: [:]),
           pngData.count <= 12 * 1024 * 1024 {
            let stamp = Int(Date().timeIntervalSince1970)
            return [AttachmentItem(
                name: "screenshot-\(stamp).png",
                mimeType: "image/png",
                isImage: true,
                byteSize: pngData.count,
                base64Data: pngData.base64EncodedString()
            )]
        }
        return []
    }
}
