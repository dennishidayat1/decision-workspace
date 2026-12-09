using System.IdentityModel.Tokens.Jwt;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using DecisionOptionWorkspace.Api.Services;
using DecisionWorkspace.Api.Controllers;
using DecisionWorkspace.Api.Data;
using DecisionWorkspace.Api.Services;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.EntityFrameworkCore;
using Microsoft.IdentityModel.Tokens;
using Npgsql;

var connectionString = new NpgsqlConnectionStringBuilder(
    Environment.GetEnvironmentVariable("DECISION_WORKSPACE_P1_TEST_DB")
        ?? throw new InvalidOperationException("Run the disposable test fixture first."));
Require(connectionString.Host == "127.0.0.1" && connectionString.Database == "p1", "Expected isolated local database.");

const string issuer = "https://isolated-auth.example.test";
const string audience = "authenticated";
var key = new SymmetricSecurityKey(RandomNumberGenerator.GetBytes(32));
var builder = WebApplication.CreateBuilder(args);
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:0");
builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer(options =>
{
    options.MapInboundClaims = false;
    options.TokenValidationParameters = new()
    {
        ValidIssuer = issuer,
        ValidAudience = audience,
        IssuerSigningKey = key,
        ValidateIssuer = true,
        ValidateAudience = true,
        ValidateIssuerSigningKey = true,
        ValidateLifetime = true,
        ClockSkew = TimeSpan.Zero
    };
});
builder.Services.AddAuthorization();
builder.Services.AddControllers().AddApplicationPart(typeof(DecisionsController).Assembly);
builder.Services.AddDbContext<AppDbContext>(options => options.UseNpgsql(connectionString.ConnectionString));
builder.Services.AddScoped<DecisionService>();
builder.Services.AddScoped<CriterionService>();
builder.Services.AddScoped<DecisionOptionService>();
builder.Services.AddScoped<DecisionOptionAttributeService>();
builder.Services.AddScoped<OptionScoreService>();
builder.Services.AddScoped<IOptionImageRepository, OptionImageRepository>();

await using var app = builder.Build();
app.UseAuthentication();
app.UseAuthorization();
app.MapControllers();
await app.StartAsync();
using var http = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
var userA = Guid.NewGuid();
var userB = Guid.NewGuid();
var tokenA = Token(userA);
var tokenB = Token(userB);
const string decisions = "/api/decisions";
var workspace = await Call(HttpMethod.Post, $"{decisions}/workspace", tokenA, new
{
    title = "P1 HTTP workspace",
    question = "Is the existing backend compatible?",
    criteria = new[] { new { name = "Quality", importance = 3 }, new { name = "Price", importance = 4 } }
}, 200, 201);
var decisionId = Id(workspace);
var decisionPath = $"{decisions}/{decisionId}";
var criteriaPath = decisionPath + "/criteria";
var optionsPath = decisionPath + "/options";
var persistedDecision = await Call(HttpMethod.Get, decisionPath, tokenA, null, 200);
var parentTimestamp = Time(persistedDecision, "createdAt");
var initialCriteria = (await Call(HttpMethod.Get, criteriaPath, tokenA, null, 200))!.AsArray();
Require(initialCriteria.Count == 2, "Legacy workspace did not save both criteria.");
foreach (var criterion in initialCriteria)
{
    Require(Time(criterion, "createdAt") == parentTimestamp &&
        Time(criterion, "updatedAt") == parentTimestamp, "Legacy criterion timestamp was not normalized.");
}
var criterionId = Id(initialCriteria[0]);
var removedCriterionId = Id(initialCriteria[1]);

var other = await Call(HttpMethod.Post, decisions, tokenB, new { title = "Other", question = "Other" }, 201, 200);
var otherPath = $"{decisions}/{Id(other)}";
var otherCriterion = await Call(HttpMethod.Post, otherPath + "/criteria", tokenB,
    new { name = "Foreign", importance = 2 }, 200);
var option = await Call(HttpMethod.Post, optionsPath, tokenA, new
{
    title = "Option A",
    sourceUrl = "https://fixture.example.test/product",
    attributes = new[] { new { name = "Size", value = "L" } },
    scores = new[] { new { criterionId, score = 3 }, new { criterionId = removedCriterionId, score = 5 } }
}, 200);
var optionId = Id(option);
var optionPath = $"{optionsPath}/{optionId}";
var scoresPath = $"/api/decision-options/{optionId}/scores";
var attributesPath = optionPath + "/attributes";
await Call(HttpMethod.Get, decisionPath + "/workspace", null, null, 401);
await Call(HttpMethod.Get, decisionPath + "/workspace", Token(userA, expired: true), null, 401);
foreach (var path in new[] { decisionPath + "/workspace", criteriaPath, optionsPath, scoresPath, attributesPath })
    await Call(HttpMethod.Get, path, tokenB, null, 404);
await Call(HttpMethod.Post, optionsPath, tokenB, new { title = "Forbidden" }, 404);
await Call(HttpMethod.Post, scoresPath, tokenB, new { criterionId, score = 4 }, 404);
await Call(HttpMethod.Post, scoresPath, tokenA, new { criterionId = Id(otherCriterion), score = 4 }, 404);
await Call(HttpMethod.Put, criteriaPath, tokenB, Array.Empty<object>(), 404);
await Call(HttpMethod.Put, attributesPath, tokenB, Array.Empty<object>(), 404);

await Call(HttpMethod.Put, attributesPath, tokenA, new[] { new { name = "Size", value = "M" } }, 200);
await Call(HttpMethod.Put, criteriaPath, tokenA, new[] { new { id = criterionId, name = "Invalid", importance = 6 } }, 400);
Require((await Call(HttpMethod.Get, criteriaPath, tokenA, null, 200))!.AsArray().Count == 2,
    "Invalid bulk criterion request changed the workspace.");
await Call(HttpMethod.Put, criteriaPath, tokenA, new[] { new { id = criterionId, name = " Quality ", importance = 4 } }, 200);
var updatedScore = await Call(HttpMethod.Post, scoresPath, tokenA, new { criterionId, score = 4 }, 200);
Require(updatedScore!["score"]!.GetValue<int>() == 4, "Legacy score upsert failed.");
var loaded = await Call(HttpMethod.Get, decisionPath + "/workspace", tokenA, null, 200);
Require(loaded!["criteria"]!.AsArray().Count == 1 && loaded["scores"]!.AsArray().Count == 1 &&
    loaded["attributes"]!.AsArray().Single()!["value"]!.GetValue<string>() == "M", "Legacy aggregate changed behavior.");

await Call(HttpMethod.Put, optionPath, tokenA, new { title = "Missing a version" }, 428);
var persistedOption = (await Call(HttpMethod.Get, optionsPath, tokenA, null, 200))!.AsArray().Single();
var expected = Time(persistedOption, "updatedAt");
var writeThroughApi = Send(HttpMethod.Put, optionPath, tokenA, new { title = "HTTP edit", expectedUpdatedAt = expected });
var writeThroughRpc = ConcurrentRpcEdit(expected);
var outcomes = await Task.WhenAll(writeThroughApi, writeThroughRpc);
Require(outcomes.Select(result => result.Status).Order().SequenceEqual(new[] { 200, 409 }),
    "Concurrent ASP.NET and RPC writers did not produce exactly one success and one conflict.");

var afterRace = (await Call(HttpMethod.Get, optionsPath, tokenA, null, 200))!.AsArray().Single();
Require(Time(afterRace, "updatedAt") > expected, "Option version did not advance.");
await using (var scope = app.Services.CreateAsyncScope())
{
    var images = scope.ServiceProvider.GetRequiredService<IOptionImageRepository>();
    Require(await images.FindOwnedAsync(userB, decisionId, optionId, default) is null, "Image lookup crossed account boundary.");
    var snapshot = await images.FindOwnedAsync(userA, decisionId, optionId, default)
        ?? throw new InvalidOperationException("Owned image lookup failed.");
    var imageVersion = snapshot.UpdatedAt.AddTicks(10);
    Require(await images.TrySetImageAsync(userA, snapshot, "https://fixture.example.test/image", imageVersion, default),
        "Legacy image compare-and-set failed.");
    Require(!await images.TrySetImageAsync(userA, snapshot, "https://fixture.example.test/stale", imageVersion, default),
        "Stale legacy image write succeeded.");
}
await Call(HttpMethod.Put, optionPath, tokenA, new { title = "After image", expectedUpdatedAt = Time(afterRace, "updatedAt") }, 409);
await Call(HttpMethod.Delete, decisionPath, tokenB, null, 404);
await Call(HttpMethod.Delete, decisionPath, tokenA, null, 204);
await Call(HttpMethod.Get, decisionPath + "/workspace", tokenA, null, 404);
await Call(HttpMethod.Get, otherPath, tokenB, null, 200);
Console.WriteLine("P1 authenticated ASP.NET regression passed, including legacy workspace timestamps and concurrent API/RPC writes.");
await app.StopAsync();

string Token(Guid user, bool expired = false) => new JwtSecurityTokenHandler().WriteToken(new JwtSecurityToken(
    issuer, audience, [new Claim("sub", user.ToString())], DateTime.UtcNow.AddMinutes(-2),
    DateTime.UtcNow.AddMinutes(expired ? -1 : 5), new SigningCredentials(key, SecurityAlgorithms.HmacSha256)));

async Task<(int Status, JsonNode? Body)> Send(HttpMethod method, string path, string? token, object? body)
{
    using var request = new HttpRequestMessage(method, path);
    if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    if (body is not null) request.Content = JsonContent.Create(body);
    using var response = await http.SendAsync(request);
    var content = response.IsSuccessStatusCode ? await response.Content.ReadAsStringAsync() : "";
    return ((int)response.StatusCode, content.Length == 0 ? null : JsonNode.Parse(content));
}

async Task<JsonNode?> Call(HttpMethod method, string path, string? token, object? body, params int[] expectedStatuses)
{
    var response = await Send(method, path, token, body);
    Require(expectedStatuses.Contains(response.Status),
        $"{method} {path} returned {response.Status}. Expected {string.Join("/", expectedStatuses)}.");
    return response.Body;
}

async Task<(int Status, JsonNode? Body)> ConcurrentRpcEdit(DateTimeOffset version)
{
    await using var db = new NpgsqlConnection(connectionString.ConnectionString);
    await db.OpenAsync();
    await using var transaction = await db.BeginTransactionAsync();
    await using var role = new NpgsqlCommand("SET LOCAL ROLE authenticated", db, transaction);
    await role.ExecuteNonQueryAsync();
    await using var claims = new NpgsqlCommand("SELECT set_config('request.jwt.claim.sub', $1, true)", db, transaction);
    claims.Parameters.AddWithValue(userA.ToString());
    await claims.ExecuteNonQueryAsync();
    await using var rpc = new NpgsqlCommand(
        "SELECT * FROM public.workspace_update_option($1, $2, $3, 'RPC edit')", db, transaction);
    rpc.Parameters.AddWithValue(decisionId);
    rpc.Parameters.AddWithValue(optionId);
    rpc.Parameters.AddWithValue(version.ToUniversalTime());
    try
    {
        await rpc.ExecuteNonQueryAsync();
        await transaction.CommitAsync();
        return (200, null);
    }
    catch (PostgresException error) when (error.SqlState == "PT409")
    {
        return (409, null);
    }
}

static Guid Id(JsonNode? item) => item!["id"]!.GetValue<Guid>();
static DateTimeOffset Time(JsonNode? item, string property) => item![property]!.GetValue<DateTimeOffset>();
static void Require(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}
