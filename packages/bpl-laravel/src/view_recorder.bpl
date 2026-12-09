import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";

export [RenderedView];
export [ViewRecorder];

# A view rendered for a request: its name and its data as JSON (as @json
# encodes it).
struct RenderedView {
    name: String,
    data: String,
}

# Views.recordInto(&recorder) appends each request-bound render here, and
# bpl-laravel/testing reads the view behind a response (assertViewIs,
# assertViewHas). Kept apart so test programs without views do not link
# what the view module imports.
struct ViewRecorder {
    views: Array<RenderedView>,

    frame new() ret ViewRecorder {
        return ViewRecorder { views: Array<RenderedView> { data: nullptr, capacity: 0, length: 0 } };
    }

    frame destroy(this: *ViewRecorder) {
        this.clear();
        this.views.destroy();
    }

    frame clear(this: *ViewRecorder) {
        loop (this.views.len() > 0) {
            local view: RenderedView = this.views.pop();
            view.name.destroy();
            view.data.destroy();
        }
    }

    frame record(this: *ViewRecorder, name: string, data: string) {
        this.views.push(RenderedView { name: String.new(name), data: String.new(data) });
    }

    frame count(this: *ViewRecorder) ret int {
        return this.views.len();
    }

    frame at(this: *ViewRecorder, index: int) ret *RenderedView {
        return this.views.getRef(index);
    }
}
