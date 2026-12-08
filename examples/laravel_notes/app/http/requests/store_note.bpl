import [Form] from "bpl-laravel";
import [Validator] from "bpl-validation";

export [StoreNote];
export validateStoreNote;
export decodeStoreNote;

struct StoreNote {
    title: string,
}

frame validateStoreNote(input: *StoreNote, validator: *Validator) {
    validator.required("title", input.title).length("title", input.title, 1, 120);
}

frame decodeStoreNote(form: *Form) ret StoreNote {
    return StoreNote { title: form.get("title").unwrapOr(nullptr) };
}
