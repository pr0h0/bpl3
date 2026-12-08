import [Validator] from "bpl-validation";

export [StoreNote];
export validateStoreNote;

struct StoreNote {
    title: string,
}

frame validateStoreNote(input: *StoreNote, validator: *Validator) {
    validator.required("title", input.title).length("title", input.title, 1, 120);
}
