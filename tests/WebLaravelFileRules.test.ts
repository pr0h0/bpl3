import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's file rules: file, image (SVG only with allow_svg), mimes from
// the sniffed type's guessed extension (MP3 is "mpga"), mimetypes with
// family wildcards, extensions from the client name, PHP upload blocking,
// sizes in kilobytes with the .file messages, dimensions with bounds and
// ratios for PNG, GIF, JPEG, BMP and WebP, and multipart/form-data
// requests through Validator.fromRequest (photos[] lists, empty file
// inputs as null, trimmed fields). The File and Dimensions builders render
// Laravel's rule order, kilobyte suffixes and replaced constraints.
const source = String.raw`import [Application], [Request], [Response], [RouteGroup] from "bpl-laravel";
import [TestClient], [TestResponse] from "bpl-laravel/testing";
import [Validator], [Rule], [FileRule], [DimensionsRule] from "bpl-laravel/validation";
import [Array] from "std/array.bpl";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import printf, malloc, free, strlen from "std/c.bpl";

# A malloc'd buffer of the bytes spelled by the hex text; the length goes to size.
frame hexBytes(hex: string, size: *long) ret string {
    local length: long = cast<long>(strlen(hex)) / 2;
    local out: string = cast<string>(malloc(cast<ulong>(length + 1)));
    loop (local i: long = 0; i < length; i = i + 1) {
        local high: int = digit(hex[i * 2]);
        local low: int = digit(hex[(i * 2) + 1]);
        out[i] = cast<char>((high * 16) + low);
    }
    out[length] = 0;
    *size = length;
    return out;
}

frame digit(ch: char) ret int {
    if ((ch >= '0') && (ch <= '9')) {
        return cast<int>(ch - '0');
    }
    return cast<int>(ch - 'a') + 10;
}

frame check(label: string, name: string, clientName: string, hex: string, rules: string) {
    local size: long = 0;
    local data: string = hexBytes(hex, &size);
    local v: Validator = Validator.fromJson("{}");
    v.withFile(name, clientName, "application/octet-stream", data, size);
    free(data);
    v.rule(name, rules);
    if (v.passes()) {
        printf("%s: pass\n", label);
    } else {
        local errors: String = v.errorsJson();
        printf("%s: %s\n", label, errors.data);
        errors.destroy();
    }
    v.destroy();
}

# 10x5 PNG header, 3x2 GIF, 640x480 JPEG (APP0 then SOF0), 4x3 BMP with a
# negative (top-down) height, 2x1 lossless WebP, an MP3 tag and SVG text.
global PNG: string = "89504e470d0a1a0a0000000d494844520000000a0000000508060000001f15c489";
global GIF: string = "4749463839610300020080000000000000ffffff2c00000000030002000002024c01003b";
global JPEG: string = "ffd8ffe000104a46494600010100000100010000ffc000110801e0028003012200021101031101";
global BMP: string = "424d460000000000000036000000280000000400000003000000ffffff01001800000000000000000000000000000000000000000000";
global WEBP: string = "524946461a000000574542505650384c0d0000002f0100000000000000000000";
global MP3: string = "494433030000000000000000ff";
global SVG: string = "3c3f786d6c2076657273696f6e3d22312e30223f3e3c73766720786d6c6e733d22687474703a2f2f7777772e77332e6f72672f323030302f737667222f3e";
global TEXT: string = "68656c6c6f20776f726c640a";

frame upload(req: *Request, res: *Response) {
    local v: Validator = Validator.fromRequest(req);
    local owner: *Validator = &v;
    defer owner.destroy();
    v.rule("title", "required|string").rule("avatar", "required|image|dimensions:min_width=100,max_height=300").rule("photos", "array|max:3").rule("photos.*", "file|mimes:txt|max:1").rule("resume", "nullable|file").rule("script", "nullable|extensions:txt");
    if (v.fails()) {
        v.sendErrors(res);
        return;
    }
    local data: String = v.validatedJson();
    res.json(data.data);
    data.destroy();
}

frame main() ret int {
    check("png image", "avatar", "me.png", PNG, "required|image");
    check("png dimensions", "avatar", "me.png", PNG, "dimensions:width=10,height=5,ratio=2/1");
    check("png too small", "avatar", "me.png", PNG, "dimensions:min_width=20,min_height=10");
    check("png ratio", "avatar", "me.png", PNG, "dimensions:ratio=3/2");
    check("png min ratio", "avatar", "me.png", PNG, "dimensions:min_ratio=1/1");
    check("png max ratio", "avatar", "me.png", PNG, "dimensions:max_ratio=1/1");
    check("gif dimensions", "avatar", "a.gif", GIF, "image|dimensions:width=3,height=2");
    check("jpeg dimensions", "avatar", "a.jpeg", JPEG, "mimes:jpeg|dimensions:width=640,height=480");
    check("bmp dimensions", "avatar", "a.bmp", BMP, "image|dimensions:width=4,height=3");
    check("webp dimensions", "avatar", "a.webp", WEBP, "image|dimensions:width=2,height=1");
    check("svg is not an image", "avatar", "a.svg", SVG, "image");
    check("svg allowed", "avatar", "a.svg", SVG, "image:allow_svg|dimensions:min_width=5000");
    check("text is not an image", "avatar", "a.png", TEXT, "image|mimes:png,gif");
    check("text mimes", "notes", "notes.md", TEXT, "mimes:txt|mimetypes:text/*|extensions:md");
    check("mp3 is mpga", "song", "song.mp3", MP3, "mimes:mp3");
    check("mp3 mimetype", "song", "song.mp3", MP3, "mimes:mpga|mimetypes:audio/mpeg");
    check("php blocked", "doc", "notes.PHP ", TEXT, "mimes:txt|extensions:txt,php ");
    check("php allowed", "doc", "notes.php", TEXT, "mimes:txt,php|extensions:php");
    check("size kilobytes", "doc", "a.png", PNG, "max:0.01|min:0.001");
    check("size message", "doc", "a.png", PNG, "size:1|between:2,3|gt:1|lte:0.001");
    check("not a string", "doc", "a.png", PNG, "string|integer|in:a.png");
    check("presence", "doc", "a.png", PNG, "required|filled|present|prohibited");
    check("text dimensions", "doc", "a.txt", TEXT, "dimensions:width=1");

    local plain: Validator = Validator.fromJson("{\"doc\":\"a.png\"}");
    plain.rule("doc", "file|image|mimes:png|extensions:png|dimensions:width=1");
    local errors: String = plain.errorsJson();
    printf("string value: %s\n", errors.data);
    errors.destroy();
    plain.destroy();

    local types: Array<string> = Array<string>.new(3);
    types.push("pdf");
    types.push("text/plain");
    types.push("image/*");
    local extensions: Array<string> = Array<string>.new(2);
    extensions.push("TXT");
    extensions.push("Md");
    local document: FileRule = Rule.file();
    document.types(&types).extensions(&extensions).maxSize(" 2MB ");
    printf("file rule: %s\n", document.toString());
    check("file rule needs every type rule", "doc", "notes.md", TEXT, document.toString());
    document.minSize("1kb");
    printf("file rule between: %s\n", document.toString());
    check("file rule too small", "doc", "notes.md", TEXT, document.toString());
    document.exactly(0.5);
    printf("file rule exactly: %s\n", document.toString());
    document.destroy();
    local avatar: FileRule = Rule.imageFile(false);
    local bounds: DimensionsRule = Rule.dimensions();
    bounds.minWidth(5.0).maxWidth(800.0).ratio(2.0).minWidth(8.0);
    avatar.max(1024.0).dimensions(&bounds).rules("required");
    printf("image rule: %s\n", avatar.toString());
    check("image rule passes", "avatar", "me.png", PNG, avatar.toString());
    bounds.destroy();
    avatar.destroy();
    local svg: FileRule = Rule.imageFile(true);
    local between: DimensionsRule = Rule.dimensions();
    between.ratioBetween(1.5, 2.5).width(10.0);
    svg.dimensions(&between);
    printf("svg rule: %s\n", svg.toString());
    between.destroy();
    svg.destroy();
    types.destroy();
    extensions.destroy();
    local bad: FileRule = Rule.file();
    try {
        bad.maxSize("10 megabytes");
    } catch (message: string) {
        printf("bad size: %s\n", message);
    }
    bad.destroy();

    local app: Application = Application.new();
    local appOwner: *Application = &app;
    defer appOwner.destroy();
    local routes: RouteGroup = app.group("");
    routes.post("/upload", "upload", upload);
    local client: TestClient = TestClient.new(&app);
    local clientOwner: *TestClient = &client;
    defer clientOwner.destroy();
    local body: StringBuilder = StringBuilder.new(512);
    local bodyOwner: *StringBuilder = &body;
    defer bodyOwner.destroy();
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\n  Holiday  \r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"C:\\\\pics\\\\me.gif\"\r\nContent-Type: image/gif\r\n\r\nGIF89a,\x01\x01\x01\x80\x01\x01\r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"photos[]\"; filename=\"a.txt\"\r\nContent-Type: text/plain\r\n\r\nfirst photo\r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"photos[]\"; filename=\"b.txt\"\r\nContent-Type: text/plain\r\n\r\nsecond photo\r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"resume\"; filename=\"\"\r\nContent-Type: application/octet-stream\r\n\r\n\r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"script\"; filename=\"run.php\"\r\nContent-Type: text/plain\r\n\r\necho\r\n");
    body.append("--XyZ--\r\n");
    local response: TestResponse = client.call("POST", "/upload", body.toString(), "multipart/form-data; boundary=XyZ", false);
    printf("upload %d %s\n", response.status(), response.content());
    response.destroy();

    body.clear();
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nTrip\r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"me.gif\"\r\nContent-Type: image/gif\r\n\r\nGIF89a,\x01\x01\x01\x80\x01\x01\r\n");
    body.append("--XyZ\r\nContent-Disposition: form-data; name=\"photos[]\"; filename=\"a.txt\"\r\nContent-Type: text/plain\r\n\r\nfirst photo\r\n");
    body.append("--XyZ--\r\n");
    local passed: TestResponse = client.call("POST", "/upload", body.toString(), "multipart/form-data; boundary=XyZ", false);
    printf("upload %d %s\n", passed.status(), passed.content());
    passed.destroy();
    return 0;
}
`;

const expected =
  'png image: pass\npng dimensions: pass\npng too small: {"avatar":["The avatar field has invalid image dimensions."]}\npng ratio: {"avatar":["The avatar field has invalid image dimensions."]}\npng min ratio: {"avatar":["The avatar field has invalid image dimensions."]}\npng max ratio: pass\ngif dimensions: pass\njpeg dimensions: pass\nbmp dimensions: pass\nwebp dimensions: pass\nsvg is not an image: {"avatar":["The avatar field must be an image."]}\nsvg allowed: pass\ntext is not an image: {"avatar":["The avatar field must be an image.","The avatar field must be a file of type: png, gif."]}\ntext mimes: pass\nmp3 is mpga: {"song":["The song field must be a file of type: mp3."]}\nmp3 mimetype: pass\nphp blocked: {"doc":["The doc field must be a file of type: txt.","The doc field must have one of the following extensions: txt, php ."]}\nphp allowed: pass\nsize kilobytes: {"doc":["The doc field must not be greater than 0.01 kilobytes."]}\nsize message: {"doc":["The doc field must be 1 kilobytes.","The doc field must be between 2 and 3 kilobytes.","The doc field must be greater than 1 kilobytes.","The doc field must be less than or equal to 0.001 kilobytes."]}\nnot a string: {"doc":["The doc field must be a string.","The doc field must be an integer.","The selected doc is invalid."]}\npresence: {"doc":["The doc field is prohibited."]}\ntext dimensions: {"doc":["The doc field has invalid image dimensions."]}\nstring value: {"doc":["The doc field must be a file.","The doc field must be an image.","The doc field must be a file of type: png.","The doc field must have one of the following extensions: png.","The doc field has invalid image dimensions."]}\nfile rule: file|mimetypes:text/plain,image/*|mimes:pdf|extensions:txt,md|max:2000\nfile rule needs every type rule: {"doc":["The doc field must be a file of type: pdf."]}\nfile rule between: file|mimetypes:text/plain,image/*|mimes:pdf|extensions:txt,md|between:1,2000\nfile rule too small: {"doc":["The doc field must be a file of type: pdf.","The doc field must be between 1 and 2000 kilobytes."]}\nfile rule exactly: file|mimetypes:text/plain,image/*|mimes:pdf|extensions:txt,md|size:0.5\nimage rule: file|max:1024|image|dimensions:min_width=8,max_width=800,ratio=2|required\nimage rule passes: pass\nsvg rule: file|image:allow_svg|dimensions:min_ratio=1.5,max_ratio=2.5,width=10\nbad size: Invalid file size suffix.\nupload 422 {"message":"The script field must have one of the following extensions: txt.","errors":{"script":["The script field must have one of the following extensions: txt."]}}\nupload 200 {"title":"Trip","avatar":"me.gif","photos":["a.txt"]}\n';

test.skipIf(skip)(
  "file, image, mimes, extensions, sizes and dimensions follow Laravel",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-file-rules-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const result = spawnSync(exe, [], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(expected);
      expect(result.status).toBe(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
