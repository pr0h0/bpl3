import [Array] from "std/array.bpl";
import printf, strcmp from "std/c.bpl";

export [Console];
export [CommandHandler];

type CommandHandler = Lambda<int>(int, *string);

struct Command {
    name: string,
    description: string,
    run: CommandHandler,
}

# The console borrows command labels and any state captured by their handlers.
struct Console {
    program: string,
    commands: Array<Command>,

    frame new(program: string) ret Console {
        return Console { program: program, commands: Array<Command>.new(4) };
    }

    frame destroy(this: *Console) {
        this.commands.destroy();
    }

    frame register(this: *Console, name: string, description: string, handler: CommandHandler) {
        if ((name == nullptr) || (name[0] == 0) || (name[0] == '-') || (description == nullptr)) {
            throw "Invalid console command";
        }
        loop (local i: int = 0; i < this.commands.len(); i = i + 1) {
            local candidate: Command = this.commands.get(i);
            if (strcmp(candidate.name, name) == 0) {
                throw "Duplicate console command";
            }
        }
        this.commands.push(Command { name: name, description: description, run: handler });
    }

    frame help(this: *Console) {
        printf("Usage: %s <command> [arguments]\n\n", this.program);
        loop (local i: int = 0; i < this.commands.len(); i = i + 1) {
            local command: Command = this.commands.get(i);
            printf("  %-16s %s\n", command.name, command.description);
        }
    }

    frame run(this: *Console, argc: int, argv: *string) ret int {
        if (argc < 2) {
            this.help();
            return 2;
        }
        local name: string = argv[1];
        if (strcmp(name, "--help") == 0) {
            this.help();
            return 0;
        }
        loop (local i: int = 0; i < this.commands.len(); i = i + 1) {
            local command: Command = this.commands.get(i);
            if (strcmp(command.name, name) == 0) {
                return command.run(argc - 2, &argv[2]);
            }
        }
        printf("Unknown command: %s\n", name);
        this.help();
        return 2;
    }
}
