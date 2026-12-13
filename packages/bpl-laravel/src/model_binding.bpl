import [Request], [Response], [RouteHandler] from "bpl-express";
import [Option] from "std/option.bpl";
import routeMissing, routeAllowsTrashed from "./routes.bpl";

export [ModelBinding];

frame modelNotFound(_req: *Request, res: *Response) {
    res.status(404).json("{\"error\":\"Model not found\"}");
}

# The resolver transfers ownership of a found model to the binding. The action
# borrows the model until it returns. The release hook also runs on a throw.
struct ModelBinding<T> {
    parameter: string,
    resolve: Lambda<Option<T>>(string),
    action: Lambda<void>(*T, *Request, *Response),
    release: Func<void>(*T),
    missing: RouteHandler,
    authorize: Option<Lambda<bool>(*T, *Request, *Response)>,
    # resolveSoftDeletableRouteBinding: used on withTrashed() routes.
    trashedResolve: Option<Lambda<Option<T>>(string)>,

    frame new(parameter: string, resolve: Lambda<Option<T>>(string), action: Lambda<void>(*T, *Request, *Response), release: Func<void>(*T)) ret ModelBinding<T> {
        if ((parameter == nullptr) || (parameter[0] == 0)) {
            throw "Model binding requires a route parameter name";
        }
        return ModelBinding<T> { parameter: parameter, resolve: resolve, action: action, release: release, missing: modelNotFound, authorize: Option<Lambda<bool>(*T, *Request, *Response)>.None, trashedResolve: Option<Lambda<Option<T>>(string)>.None };
    }

    frame can(this: *ModelBinding<T>, authorize: Lambda<bool>(*T, *Request, *Response)) {
        this.authorize = Option<Lambda<bool>(*T, *Request, *Response)>.Some(authorize);
    }

    # The resolver that includes soft-deleted models, which routes marked
    # withTrashed() use (as Laravel's resolveSoftDeletableRouteBinding).
    frame withTrashed(this: *ModelBinding<T>, resolve: Lambda<Option<T>>(string)) {
        this.trashedResolve = Option<Lambda<Option<T>>(string)>.Some(resolve);
    }

    # A missing model gets the route's missing() response when it has one,
    # otherwise `missing` (404 by default).
    frame fail(this: *ModelBinding<T>, req: *Request, res: *Response) {
        if (!routeMissing(req, res)) {
            this.missing(req, res);
        }
    }

    frame handle(this: *ModelBinding<T>, req: *Request, res: *Response) {
        local key: Option<string> = req.getParam(this.parameter);
        if (!key.isSome()) {
            this.fail(req, res);
            return;
        }
        local resolve: Lambda<Option<T>>(string) = this.resolve;
        if (this.trashedResolve.isSome() && routeAllowsTrashed()) {
            resolve = this.trashedResolve.unwrap();
        }
        local found: Option<T> = resolve(key.unwrap());
        if (!found.isSome()) {
            this.fail(req, res);
            return;
        }
        local model: T = found.unwrap();
        local release: Func<void>(*T) = this.release;
        defer release(&model);
        if (this.authorize.isSome()) {
            local check: Lambda<bool>(*T, *Request, *Response) = this.authorize.unwrap();
            if (!check(&model, req, res)) {
                return;
            }
        }
        this.action(&model, req, res);
    }
}
