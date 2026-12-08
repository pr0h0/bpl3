import [Application], [Provider], boot from "bpl-laravel";
import [Services], provideApplication from "../app/providers/app_provider.bpl";
import [Array] from "std/array.bpl";

export configure;

frame configure(app: *Application, services: *Services) {
    local providers: Array<Provider<Services>> = Array<Provider<Services>>.new(1);
    local owner: *Array<Provider<Services>> = &providers;
    defer owner.destroy();
    providers.push(provideApplication());
    boot<Services>(app, services, &providers);
}
