import [SQLite] from "bpl-sqlite";
import [ModelQuery], [ModelCollection], [SqlRow], [SqlValue] from "./sqlite.bpl";
import [Faker] from "bpl-faker";
import [Array] from "std/array.bpl";
import free, malloc from "std/c.bpl";

export [Faker];
export [Factory];

frame noSequence(_row: *SqlRow, _index: int) {
}

# A sequence of values cycled across created rows, or a callback receiving
# each row's index in the create() call.
struct FactorySequence {
    column: string,
    values: *Array<SqlValue>,
    apply: Lambda<void>(*SqlRow, int),
}

# A state callback; callable arrays need a struct wrapper.
struct FactoryState {
    apply: Lambda<void>(*SqlRow, *Faker),
}

struct FactoryHook<T> {
    run: Lambda<void>(*T),
}

# A belongs-to parent created once per create() call; its id fills `column`.
struct FactoryParent {
    column: string,
    create: Lambda<long>(),
}

# Children created for every new row; `create` receives the foreign key
# column and the new row's id.
struct FactoryChild {
    column: string,
    create: Lambda<void>(string, long),
}

# Laravel's model factories for a ModelQuery<T> model. `query` returns a
# fresh query for the model's table (as a relationship's `related`
# callback) and `definition` fills a row's default attributes from the
# Faker. Rows are inserted with the model's query and read back by their
# "id" column. Text values may borrow Faker output or other storage that
# outlives create(). Factories passed to has() or for() are borrowed.
struct Factory<T> {
    query: Lambda<ModelQuery<T>>(),
    definition: Lambda<void>(*SqlRow, *Faker),
    faker: *Faker,
    ownsFaker: bool,
    amount: int,
    states: Array<FactoryState>,
    sequences: Array<FactorySequence>,
    overrides: SqlRow,
    parents: Array<FactoryParent>,
    children: Array<FactoryChild>,
    after: Array<FactoryHook<T>>,

    frame new(query: Lambda<ModelQuery<T>>(), definition: Lambda<void>(*SqlRow, *Faker)) ret Factory<T> {
        local faker: *Faker = cast<*Faker>(malloc(sizeof(Faker)));
        if (faker == nullptr) {
            throw "Out of memory";
        }
        faker[0] = Faker.new();
        local factory: Factory<T> = Factory<T>.using(query, definition, faker);
        factory.ownsFaker = true;
        return factory;
    }

    # A factory drawing from a borrowed Faker, such as a seeded one.
    frame using(query: Lambda<ModelQuery<T>>(), definition: Lambda<void>(*SqlRow, *Faker), faker: *Faker) ret Factory<T> {
        return Factory<T> { query: query, definition: definition, faker: faker, ownsFaker: false, amount: 1, states: Array<FactoryState>.new(0), sequences: Array<FactorySequence>.new(0), overrides: SqlRow.new(), parents: Array<FactoryParent>.new(0), children: Array<FactoryChild>.new(0), after: Array<FactoryHook<T>>.new(0) };
    }

    frame destroy(this: *Factory<T>) {
        if (this.ownsFaker) {
            this.faker.destroy();
            free(cast<*void>(this.faker));
        }
        this.states.destroy();
        this.sequences.destroy();
        this.overrides.destroy();
        this.parents.destroy();
        this.children.destroy();
        this.after.destroy();
    }

    # How many rows create() and raw() produce, as count($n).
    frame count(this: *Factory<T>, amount: int) ret *Factory<T> {
        if (amount < 0) {
            throw "Factory count must not be negative";
        }
        this.amount = amount;
        return this;
    }

    # Changes attributes after the definition, as state(); states apply in
    # the order added.
    frame state(this: *Factory<T>, apply: Lambda<void>(*SqlRow, *Faker)) ret *Factory<T> {
        this.states.push(FactoryState { apply: apply });
        return this;
    }

    # Fixes an attribute for every row, as create(['column' => value]).
    # Applied after states and sequences.
    frame set(this: *Factory<T>, column: string, value: SqlValue) ret *Factory<T> {
        this.overrides.set(column, value);
        return this;
    }

    # Cycles `values` through `column` across the created rows, as
    # sequence(['column' => a], ['column' => b]). The list is borrowed.
    frame sequence(this: *Factory<T>, column: string, values: *Array<SqlValue>) ret *Factory<T> {
        if ((column == nullptr) || (values == nullptr) || (values.len() == 0)) {
            throw "A factory sequence needs a column and at least one value";
        }
        this.sequences.push(FactorySequence { column: column, values: values, apply: cast<Lambda<void>(*SqlRow, int)>(noSequence) });
        return this;
    }

    # Calls `apply` with each row and its index in the create() call, as
    # sequence(fn (Sequence $sequence) => ...).
    frame sequence(this: *Factory<T>, apply: Lambda<void>(*SqlRow, int)) ret *Factory<T> {
        this.sequences.push(FactorySequence { column: nullptr, values: nullptr, apply: apply });
        return this;
    }

    # Creates one parent with `parent` per create() call and stores its id in
    # `column`, as for(Parent::factory()).
    frame for<TParent>(this: *Factory<T>, parent: *Factory<TParent>, column: string) ret *Factory<T> {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        this.parents.push(FactoryParent { column: column, create: parent.createId });
        return this;
    }

    # Creates `child` rows for each new row with `column` set to its id, as
    # has(Child::factory()->count(n)).
    frame has<TChild>(this: *Factory<T>, child: *Factory<TChild>, column: string) ret *Factory<T> {
        if (column == nullptr) {
            throw "Missing SQL identifier";
        }
        this.children.push(FactoryChild { column: column, create: child.createFor });
        return this;
    }

    # Runs `callback` on every created model, as afterCreating().
    frame afterCreating(this: *Factory<T>, callback: Lambda<void>(*T)) ret *Factory<T> {
        this.after.push(FactoryHook<T> { run: callback });
        return this;
    }

    frame build(this: *Factory<T>, row: *SqlRow, index: int) {
        this.definition(row, this.faker);
        loop (local i: int = 0; i < this.states.len(); i = i + 1) {
            local state: FactoryState = this.states.get(i);
            state.apply(row, this.faker);
        }
        loop (local i: int = 0; i < this.sequences.len(); i = i + 1) {
            local sequence: FactorySequence = this.sequences.get(i);
            if (sequence.values != nullptr) {
                row.set(sequence.column, sequence.values.get(index % sequence.values.len()));
            } else {
                sequence.apply(row, index);
            }
        }
        loop (local i: int = 0; i < this.overrides.columns.len(); i = i + 1) {
            row.set(this.overrides.columns.get(i), this.overrides.values.get(i));
        }
    }

    # The attribute rows create() would insert, without touching the
    # database, as raw(). Parents are not created. Destroy every row and the
    # array; text values borrow the Faker.
    frame raw(this: *Factory<T>) ret Array<SqlRow> {
        local rows: Array<SqlRow> = Array<SqlRow>.new(this.amount);
        loop (local i: int = 0; i < this.amount; i = i + 1) {
            local row: SqlRow = SqlRow.new();
            this.build(&row, i);
            rows.push(row);
        }
        return rows;
    }

    # Inserts the rows and returns the created models in insertion order.
    frame create(this: *Factory<T>) ret ModelCollection<T> {
        local query: ModelQuery<T> = this.query();
        local queryOwner: *ModelQuery<T> = &query;
        defer queryOwner.destroy();
        local parentIds: Array<long> = Array<long>.new(this.parents.len());
        local parentOwner: *Array<long> = &parentIds;
        defer parentOwner.destroy();
        loop (local i: int = 0; i < this.parents.len(); i = i + 1) {
            local parent: FactoryParent = this.parents.get(i);
            parentIds.push(parent.create());
        }
        local ids: Array<SqlValue> = Array<SqlValue>.new(this.amount);
        local idsOwner: *Array<SqlValue> = &ids;
        defer idsOwner.destroy();
        loop (local i: int = 0; i < this.amount; i = i + 1) {
            local row: SqlRow = SqlRow.new();
            local rowOwner: *SqlRow = &row;
            defer rowOwner.destroy();
            this.build(&row, i);
            loop (local p: int = 0; p < this.parents.len(); p = p + 1) {
                row.set(this.parents.get(p).column, SqlValue.Integer(parentIds.get(p)));
            }
            local id: long = query.insert(&row);
            ids.push(SqlValue.Integer(id));
            loop (local c: int = 0; c < this.children.len(); c = c + 1) {
                local child: FactoryChild = this.children.get(c);
                child.create(child.column, id);
            }
        }
        local reader: ModelQuery<T> = this.query();
        local readerOwner: *ModelQuery<T> = &reader;
        defer readerOwner.destroy();
        local models: ModelCollection<T> = reader.whereIn("id", &ids).orderBy("id", false).get();
        loop (local i: int = 0; i < this.after.len(); i = i + 1) {
            local hook: FactoryHook<T> = this.after.get(i);
            loop (local m: int = 0; m < models.len(); m = m + 1) {
                hook.run(models.getRef(m));
            }
        }
        return models;
    }

    # Creates a single model regardless of count(), as createOne().
    frame createOne(this: *Factory<T>) ret T {
        local self: *Factory<T> = this;
        local amount: int = this.amount;
        defer {
            self.amount = amount;
        }
        this.amount = 1;
        local models: ModelCollection<T> = this.create();
        local model: T = models.items.pop();
        models.destroy();
        return model;
    }

    # Creates one row and returns its id; used by for().
    frame createId(this: *Factory<T>) ret long {
        local row: SqlRow = SqlRow.new();
        local rowOwner: *SqlRow = &row;
        defer rowOwner.destroy();
        local query: ModelQuery<T> = this.query();
        local queryOwner: *ModelQuery<T> = &query;
        defer queryOwner.destroy();
        this.build(&row, 0);
        loop (local i: int = 0; i < this.parents.len(); i = i + 1) {
            local parent: FactoryParent = this.parents.get(i);
            row.set(parent.column, SqlValue.Integer(parent.create()));
        }
        return query.insert(&row);
    }

    # Creates count() rows with `column` set to `parent`; used by has().
    frame createFor(this: *Factory<T>, column: string, parent: long) {
        this.overrides.set(column, SqlValue.Integer(parent));
        local models: ModelCollection<T> = this.create();
        models.destroy();
    }
}
