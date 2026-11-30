package edu.baylor.ecs.cloudhubs.mvp.MVPComponents.api.component.endpoint.extractors;

import edu.baylor.ecs.cloudhubs.mvp.MVPComponents.api.component.models.SecurityRule;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class YamlSecurityConfigParserTest {

    @TempDir
    Path dir;

    private List<SecurityRule> parse(String rules) throws IOException {
        Path yml = dir.resolve("application.yml");
        Files.writeString(yml, "security:\n  authorization-rules:\n" + rules);
        return YamlSecurityConfigParser.parseYamlSecurityConfig(yml);
    }

    @Test
    void stripsRolePrefixSoYamlRolesMatchTheRoleNamesUsedDownstream() throws IOException {
        List<SecurityRule> rules = parse("""
                    - paths: ["/api/v1/adminuserservice/users/**"]
                      authorities: ["ROLE_ADMIN"]
                    - paths: ["/api/v1/inside_pay_service/**"]
                      authorities: ["ROLE_ADMIN", "ROLE_USER"]
                """);

        assertEquals(List.of("ADMIN"), rules.get(0).getRequiredRoles());
        assertEquals(List.of("ADMIN", "USER"), rules.get(1).getRequiredRoles());
    }

    @Test
    void keepsRolesWithoutThePrefixUnchanged() throws IOException {
        List<SecurityRule> rules = parse("""
                    - paths: ["/api/v1/reports/**"]
                      authorities: ["AUDITOR"]
                """);

        assertEquals(List.of("AUDITOR"), rules.get(0).getRequiredRoles());
    }

    @Test
    void treatsPermitAllAndAuthenticatedAsAccessLevelsNotRoles() throws IOException {
        List<SecurityRule> rules = parse("""
                    - paths: ["/public/**"]
                      authorities: ["permitAll"]
                    - paths: ["/private/**"]
                      authorities: ["authenticated"]
                """);

        assertTrue(rules.get(0).isPermitAll());
        assertNull(rules.get(0).getRequiredRoles());
        assertTrue(rules.get(1).isAuthenticated());
        assertFalse(rules.get(1).isPermitAll());
        assertNull(rules.get(1).getRequiredRoles());
    }
}
